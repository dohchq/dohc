import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { filesFromAccumulator, foldLogOps, type RelayOp } from "../../share-web/viewer/src/model";
import type { SyncRelayHandler } from "./server";
import type { SyncRelayStorage } from "./storage";
import type { StorageContext } from "./storage/context";
import { currentLiveDocumentMoment } from "./storage/liveDocumentAuthority";
import {
  appendLog,
  claimWorkspace,
  closeTestStorage,
  closeTestStorages,
  createShare,
  json,
  jsonBody,
  linkRequest,
  linkSecret,
  logOp,
  moment,
  putBlob,
  replayNamedShare,
  RELAY_EXCHANGE_KEY,
  request,
  resetOpSeq,
  sequenced,
  sha256,
  testHandler,
  testStorage,
  TEST_BROWSER_SESSION_LIMITS,
} from "./testing";

afterEach(closeTestStorages);
beforeEach(resetOpSeq);

const GRANTER = "granter";
const WORKSPACE = "workspace-a";

type ServedOp = { relaySeq: number; opKind: string; payload: Record<string, unknown> };

// With what links that can edit need.
const relay = (storage: SyncRelayStorage) =>
  testHandler(storage, {
    relayExchangeKey: RELAY_EXCHANGE_KEY,
    publicEditRelease: { version: 1 },
    namedBrowserSessionLimits: TEST_BROWSER_SESSION_LIMITS,
  });

async function readLog(h: SyncRelayHandler, user: string, shareId: string, since = 0) {
  const response = await h(request(user, `/sync/shares/${shareId}/log?since=${since}`));
  expect(response.status, await response.clone().text()).toBe(200);
  const page = await json(response);
  return { ops: page.ops as ServedOp[], nextCursor: page.nextCursor as number, body: page };
}

const blobStatus = async (h: SyncRelayHandler, user: string, shareId: string, body: string) => ({
  status: (await h(request(user, `/sync/shares/${shareId}/blobs/${sha256(body)}`))).status,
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
    const h = relay(storage);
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

  const post = (storage: SyncRelayStorage, shareId: string) =>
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
  const shown = (storage: SyncRelayStorage) =>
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

  it("keeps a notice about the file on the recipient's phone until the file is really gone", async () => {
    const { storage, shareId, send } = await shared("view");
    post(storage, shareId);
    expect(shown(storage)).toBe(true);
    for (const op of Object.values(REFUSED)) {
      await send(op());
      expect(shown(storage)).toBe(true);
    }
    await send(change("rename", [A, "new"], ["private/a.txt", "new"], "object-a"));
    expect(shown(storage)).toBe(false);
    // Too late to bring it back.
    await send(change("rename", ["private/a.txt", "old"], [A, "old"], "object-a"));
    expect(shown(storage)).toBe(false);
  });

  // Later changes to the same names must not make an old refusal look like a change main took.
  it.each(["main", "copy"])("still knows it in %s once its names were used again", async (at) => {
    const storage = await testStorage();
    const h = relay(storage);
    await claimWorkspace(h, GRANTER, WORKSPACE);
    for (const body of ["old", "new", "newer"]) await putBlob(h, GRANTER, WORKSPACE, body);
    const inVersion = (op: ReturnType<typeof moment>) => ({
      ...op,
      payload: { ...op.payload, versionId: at },
    });
    const version = { versionId: "copy", name: "Copy", kind: "named", createdAtMs: 1 };
    await appendLog(h, GRANTER, WORKSPACE, [
      logOp("version.create", { ...version, forkSnapshots: [] }),
      ...[
        moment(A, "old", { objectId: "object-a" }),
        change("rename", [A, "old"], ["private/a.txt", "old"], "object-a"),
        moment(A, "new", { objectId: "object-b" }),
        // Another computer still had the first file here.
        change("rename", [A, "old"], ["docs/free.txt", "old"], "object-a"),
        change("rename", [A, "new"], [B, "new"], "object-b"),
        change("write", [B, "new"], [B, "newer"], "object-b"),
      ].map(inVersion),
    ]);
    for (const access of ["view", "edit"]) {
      const recipient = { recipientEmail: `${access}@dohc.test`, paths: ["docs"], access };
      const versionId = at === "main" ? {} : { versionId: at };
      const shareId = await createShare(h, GRANTER, WORKSPACE, { ...recipient, ...versionId });
      const { ops, body } = await readLog(h, access, shareId);
      expect(replayNamedShare(new Map(), ops)).toEqual(new Map([[B, sha256("newer")]]));
      expect(JSON.stringify(body)).not.toContain("free.txt");
    }
  });

  it("takes a notice off the phone with its file, whatever was refused at its name", async () => {
    const { storage, shareId, send } = await shared("view");
    // The first file moves on, and another takes its name.
    await send(
      change("rename", [A, "new"], ["docs/moved.txt", "new"], "object-a"),
      moment(A, "other", { objectId: "object-later" }),
      change("write", [A, "old"], [A, "stale"], "object-a"),
    );
    post(storage, shareId);
    expect(shown(storage)).toBe(true);
    await send(change("delete", [A, "other"], [A, "other"], "object-later"));
    expect(shown(storage)).toBe(false);
  });

  it("stays refused when it is sent again, and after the home is restored", async () => {
    const { storage, h, send, follow, main } = await shared("edit");
    const { db } = storage as StorageContext;
    const refused = () =>
      db.prepare("SELECT relay_seq FROM sync_relay_refused_changes").all().length;
    const late = change("rename", [A, "old"], ["docs/c.txt", "old"], "object-a");
    await send(late);
    await send(late);
    expect(refused()).toBe(1);
    // A computer that lost its place sends all it has under a new name.
    await appendLog(h, GRANTER, WORKSPACE, [{ ...late, originSeq: 0 }], { originId: "origin-b" });
    expect(refused()).toBe(2);
    expect((await follow()).copy).toEqual(main());

    const identity = { replicationEpoch: "epoch-2", streamIdentity: "stream-2" };
    const rotated = await h(request(GRANTER, `/sync/${WORKSPACE}/epoch`, jsonBody(identity)));
    expect(rotated.status, await rotated.clone().text()).toBe(200);
    const restored = { originId: "origin-c", ...identity };
    const again = [
      moment(A, "newer", { objectId: "object-a", originSeq: 0 }),
      moment(B, "other", { objectId: "object-b", originSeq: 1 }),
      { ...change("delete", [A, "new"], [A, "new"], "object-a"), originSeq: 2 },
    ];
    await appendLog(h, GRANTER, WORKSPACE, again, restored);
    expect(refused()).toBe(3);
    const { copy, whole } = await follow();
    expect(main().get(A)).toBe(sha256("newer"));
    expect(copy).toEqual(main());
    expect(whole).toEqual(main());

    db.prepare("DELETE FROM sync_relay_workspaces WHERE workspace_id = ?").run(WORKSPACE);
    expect(refused()).toBe(0);
  });

  it("resets no link page for a file whose first change was refused", async () => {
    const { h, shareId, send } = await shared("view");
    const capability = await openLink(h, shareId, "view");
    const C = "docs/c.txt";
    await send(
      moment(A, "stale", { objectId: "object-c" }),
      moment(C, "other", { objectId: "object-c" }),
    );
    const read = async (path: string) =>
      json(await h(linkRequest(capability, `/sync/link${path}`)));
    const { nextCursor } = await read("/log?current=true&since=0&limit=500");
    await send(change("delete", [C, "other"], [C, "other"], "object-c"));
    const { ops } = await read(`/log?current=true&since=${String(nextCursor)}&limit=500`);
    expect(ops).toMatchObject([{ opKind: "file.current", payload: { file: null } }]);
  });

  it("builds a proposal on the file that is there, not on one a refused move named", async () => {
    const { h, storage, shareId, send } = await shared("edit");
    await send(change("rename", ["private/p.txt", "hidden"], [A, "hidden"], "object-p"));
    const after = "proposed";
    await h(
      request("reader", `/sync/shares/${shareId}/blobs/${sha256(after)}`, {
        method: "PUT",
        body: after,
      }),
    );
    const op = {
      basedOnPath: A,
      basedOnBlobSha256: sha256("new"),
      operation: "write",
      afterPath: A,
      afterBlobSha256: sha256(after),
      afterContentKind: "text",
      afterByteLength: after.length,
      recordedAtMs: 9000,
    };
    const proposals = `/sync/shares/${shareId}/proposals`;
    const sent = await h(request("reader", proposals, jsonBody({ submitId: "one", ops: [op] })));
    expect(sent.status, await sent.clone().text()).toBe(200);
    const { db } = storage as StorageContext;
    expect(
      db.prepare("SELECT based_on_object_id AS id FROM sync_relay_share_proposal_ops").all(),
    ).toEqual([{ id: "object-a" }]);
  });

  it.each(["main", "copy"])(
    "finds no replaced file in %s once the one in its place is gone",
    async (at) => {
      const storage = await testStorage();
      const h = relay(storage);
      await claimWorkspace(h, GRANTER, WORKSPACE);
      for (const body of ["old", "new", "other"]) await putBlob(h, GRANTER, WORKSPACE, body);
      const text = { payloadAfterContentKind: "text", payloadAfterByteLength: 3 };
      const send = (...ops: ReturnType<typeof moment>[]) =>
        appendLog(
          h,
          GRANTER,
          WORKSPACE,
          ops.map((op) => ({ ...op, payload: { ...op.payload, ...text, versionId: at } })),
        );
      const fork = { path: B, objectId: "object-fork", blobSha256: sha256("other") };
      await appendLog(h, GRANTER, WORKSPACE, [
        logOp("version.create", {
          ...{ versionId: "copy", name: "Copy", kind: "named", createdAtMs: 1 },
          forkSnapshots: [{ ...fork, contentKind: "text", latestMomentId: "m", updatedAtMs: 1 }],
        }),
      ]);
      const found = (path: string) =>
        storage.objectIdAtPathInVersion({ workspaceId: WORKSPACE, versionId: at, path });
      for (const late of [false, true]) {
        await send(
          moment(A, "old", { objectId: "object-a" }),
          change("write", [A, "old"], [A, "new"], "object-b"),
        );
        expect(found(A)).toBe("object-b");
        if (late) await send(change("delete", [A, "old"], [A, "old"], "object-a"));
        await send(change("delete", [A, "new"], [A, "new"], "object-b"));
        expect.soft(found(A), `with a late delete: ${late}`).toBeUndefined();
        const document = { workspaceId: WORKSPACE, mainVersionId: "main", lineageClaimId: "claim" };
        const opened = { ...document, objectId: "object-a" };
        expect
          .soft(
            currentLiveDocumentMoment(storage as StorageContext, opened, A),
            `with a late delete: ${late}`,
          )
          .toBeUndefined();
      }
      if (at === "main") return;
      // A file the version began with is found once a change to it names it.
      await send(change("write", [B, "other"], [B, "new"], "object-fork"));
      expect(found(B)).toBe("object-fork");
    },
  );

  it("confirms only the exact accepted change even after later writes at the same path", async () => {
    const { storage, send } = await shared("view");
    const at = { workspaceId: WORKSPACE, path: A, objectId: "object-a" };
    await send(
      moment(A, "newer", {
        objectId: at.objectId,
        beforePath: A,
        beforeContent: "new",
        momentId: "taken",
        payload: {
          metadata: { origin: "restore", correlationId: "phone-version:accepted:earlier" },
        },
      }),
      moment(A, "other", {
        objectId: at.objectId,
        beforePath: A,
        beforeContent: "newer",
        momentId: "later",
        payload: { metadata: { origin: "api", correlationId: "phone-version:other:earlier" } },
      }),
      moment(A, "newer", {
        objectId: at.objectId,
        beforePath: A,
        beforeContent: "old",
        momentId: "refused",
        payload: {
          metadata: { origin: "restore", correlationId: "phone-version:rejected:earlier" },
        },
      }),
      moment(A, "other", { objectId: "duplicate", momentId: "collision" }),
    );
    expect(
      storage.objectIdAtPathInVersion({ workspaceId: WORKSPACE, versionId: "main", path: A }),
    ).toBe(at.objectId);
    await send(
      ...Array.from({ length: 51 }, (_, index) => {
        const [before, after] =
          index % 2 === 0 ? (["other", "new"] as const) : (["new", "other"] as const);
        return change("write", [A, before], [A, after], at.objectId);
      }),
    );
    const replay = (id: string, scope = at) =>
      storage.mainRestoreMoment({ ...scope, correlationId: `phone-version:${id}:earlier` });
    expect(replay("accepted")).toBe("taken");
    expect(replay("rejected")).toBe("refused");
    expect(replay("other")).toBeNull();
    expect(replay("accepted", { ...at, path: B })).toBeNull();
    expect(replay("accepted", { ...at, objectId: "object-b" })).toBeNull();
    expect(replay("accepted", { ...at, workspaceId: "other" })).toBeNull();
    expect(storage.mainWriteStatus({ ...at, momentId: "taken" })).toBe("taken");
    expect(storage.mainWriteStatus({ ...at, momentId: "refused" })).toBe("refused");
    expect(storage.mainWriteStatus({ ...at, objectId: "duplicate", momentId: "collision" })).toBe(
      "refused",
    );
    expect(storage.mainWriteStatus({ ...at, path: B, momentId: "taken" })).toBeNull();
    expect(storage.mainWriteStatus({ ...at, momentId: "unknown" })).toBeNull();
  });

  it("opens the file that is there for live editing, and no private one", async () => {
    const { storage, send } = await shared("edit");
    const sized = { payloadAfterContentKind: "text", payloadAfterByteLength: 3 };
    const op = (made: ReturnType<typeof moment>) => ({
      ...made,
      payload: { ...made.payload, ...sized },
    });
    await send(
      op(change("write", [A, "new"], [A, "newer"], "object-a")),
      op(change("rename", ["private/p.txt", "hidden"], [A, "hidden"], "object-p")),
      op(change("write", [A, "old"], [A, "stale"], "object-a")),
    );
    const opened = (objectId: string) =>
      currentLiveDocumentMoment(
        storage as StorageContext,
        { workspaceId: WORKSPACE, mainVersionId: "main", objectId, lineageClaimId: "claim" },
        A,
      )?.blob_sha256;
    const main = { workspaceId: WORKSPACE, versionId: "main" };
    expect(storage.objectIdAtPathInVersion({ ...main, path: A })).toBe("object-a");
    expect(opened("object-a")).toBe(sha256("newer"));
    expect(opened("object-p")).toBeUndefined();
  });

  it("changes no earlier version that a link with Edit reads", async () => {
    const { h, storage, shareId, send } = await shared("edit");
    const capability = await openLink(h, shareId, "edit");
    const blob = async (body: string) =>
      (await h(linkRequest(capability, `/sync/link/blobs/${sha256(body)}`))).status;
    expect(storage.getEpochLogFloor(WORKSPACE)).toBe(0);
    for (const op of Object.values(REFUSED)) {
      await send(op());
      expect(await blob("old")).toBe(200);
      expect(await blob("stale")).toBe(404);
    }
    await send(change("rename", [A, "new"], ["private/a.txt", "new"], "object-a"));
    expect(await blob("old")).toBe(404);
  });
});

async function openLink(h: SyncRelayHandler, shareId: string, access: string) {
  const link = await json(
    await h(request(GRANTER, `/sync/${WORKSPACE}/shares/${shareId}/links`, jsonBody({ access }))),
  );
  const secret = linkSecret(link.url);
  const init = jsonBody({ secret });
  const headers = new Headers(init.headers);
  headers.set("x-dohc-relay-exchange-key", RELAY_EXCHANGE_KEY);
  const opened = await json(await h(request(null, "/sync/link-exchange", { ...init, headers })));
  return String(opened.capabilityToken);
}

// Whoever reads at every step and whoever first reads at the end hold just what main, or the
// version, holds. Computers that are behind send some changes, so the server refuses those.
describe("any mix of changes", () => {
  type LinkCopy = Parameters<typeof foldLogOps>[0];
  type LinkFile = Parameters<LinkCopy["set"]>[1];
  type State = { path: string; body: string } | null;
  const PATHS = ["docs/a.txt", "docs/b.txt", "docs/c.txt", "private/a.txt", "private/b.txt"];
  const BODIES = ["one", "two", "three", "four"];
  const STEPS = 40;

  function randomFrom(seed: number) {
    let state = seed;
    const next = () => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
      return (state >>> 8) / 2 ** 24;
    };
    return { next, pick: <T>(from: readonly T[]) => from[Math.floor(next() * from.length)]! };
  }

  // Keep each run short enough for a busy worker. Seeds 13–20 also try reserved names.
  const ranges = [
    [1, 6],
    [7, 12],
    [13, 20],
  ] as const;
  const batches = ["main", "copy"].flatMap((at) =>
    ranges.map(([first, last]) => [at, first, last] as const),
  );
  it.each(batches)("readers of %s agree for seeds %i–%i", async (at, first, last) => {
    // A timed-out attempt can resume during its retry. Stop it before it starts more work.
    const attempt = new AbortController();
    onTestFinished(() => attempt.abort());
    let taken = 0;
    let refused = 0;
    let reused = 0;
    let pages = 0;
    let takenLater = 0;
    for (let seed = first; seed <= last; seed += 1) {
      attempt.signal.throwIfAborted();
      const { next, pick } = randomFrom(seed);
      // The last ones also try a name that dohc keeps no file under.
      const names = seed > 12 ? [...PATHS, ".env"] : PATHS;
      const storage = await testStorage();
      const h = relay(storage);
      await claimWorkspace(h, GRANTER, WORKSPACE);
      for (const body of BODIES) await putBlob(h, GRANTER, WORKSPACE, body);
      // What each file was at any time, by what the server took and what it didn't.
      const known = new Map<string, State[]>([
        ["first", [{ path: PATHS[0]!, body: "one" }]],
        ["hidden", [{ path: PATHS[3]!, body: "two" }]],
      ]);
      const begin = [...known].map(([objectId, [state]]) => ({ objectId, ...state! }));
      const forkSnapshots = begin.map(({ objectId, path, body }) => ({
        path,
        objectId,
        blobSha256: sha256(body),
        contentKind: "text",
        latestMomentId: `begin-${objectId}`,
        updatedAtMs: 1,
        metadata: {},
      }));
      const version = { versionId: "copy", name: "Copy", kind: "named", createdAtMs: 1 };
      const initial =
        at === "main"
          ? begin.map(({ objectId, path, body }, originSeq) =>
              moment(path, body, { objectId, originSeq }),
            )
          : sequenced([{ opKind: "version.create", payload: { ...version, forkSnapshots } }]);
      await appendLog(h, GRANTER, WORKSPACE, initial);
      let originSeq = initial.length;

      const files = () =>
        new Map(
          storage
            .readCurrentFileState({
              workspaceId: WORKSPACE,
              versionId: at,
              selectorPaths: ["docs"],
              limit: 100,
            })
            .files.map((file) => [file.path, file.blobSha256]),
        );
      const versionId = at === "main" ? {} : { versionId: at };
      const named = [];
      const links = [];
      for (const access of ["view", "edit"] as const) {
        const recipient = { recipientEmail: `${access}@dohc.test`, paths: ["docs"], access };
        const shareId = await createShare(h, GRANTER, WORKSPACE, { ...recipient, ...versionId });
        named.push({ access, shareId, since: 0, copy: new Map<string, string>() });
        // Only main has links with Edit, and only those read each change. A page follows the files.
        if (access === "edit" && at === "copy") continue;
        const capability = await openLink(h, shareId, access);
        for (const current of access === "edit" ? [true, false] : [true])
          links.push({ capability, current, since: 0, copy: new Map() as LinkCopy });
      }
      const readNamed = async (reader: { access: string; shareId: string }, since: number) => {
        const page = await readLog(h, reader.access, reader.shareId, since);
        const text = JSON.stringify(page.body);
        expect(text).not.toContain("private");
        expect(text).not.toContain(".env");
        // Nobody is told of a file and then refused it.
        for (const { payload } of page.ops)
          if (payload.payloadAfterBlobSha256 && payload.operation !== "delete") {
            const blob = `/sync/shares/${reader.shareId}/blobs/${String(payload.payloadAfterBlobSha256)}`;
            expect((await h(request(reader.access, blob))).status, text).toBe(200);
          }
        return page;
      };
      const viaLink = async (capability: string, path: string) => {
        const response = await h(linkRequest(capability, `/sync/link${path}`));
        const body = await json(response);
        expect(response.status, JSON.stringify(body)).toBe(200);
        return body;
      };
      /** Follows the link as its page does, which starts from the list, and again when it is told to. */
      const readLink = async (
        { capability, current }: { capability: string; current: boolean },
        copy: LinkCopy,
        since: number,
      ) => {
        const page = await viaLink(capability, `/log?current=${current}&since=${since}&limit=500`);
        const ops = page.ops as RelayOp[];
        foldLogOps(copy, ops);
        if (current && (since === 0 || ops.some((op) => op.opKind === "files.reset"))) {
          copy.clear();
          for (const file of (await viaLink(capability, "/current")).files as LinkFile[])
            copy.set(file.path, file);
        }
        return Number(page.nextCursor);
      };
      const shownBy = (copy: LinkCopy) =>
        new Map(filesFromAccumulator(copy).map((file) => [file.path, file.blobSha256]));

      const usedBy = new Map<string, Set<string>>();
      const { db } = storage as StorageContext;
      const places = () =>
        db
          .prepare(
            `SELECT path, state_relay_seq FROM sync_relay_current_files
             WHERE version_id = ? ORDER BY path`,
          )
          .all(at);
      // An open link page follows a file by its id. It can't tell once the server has one file under
      // two names, or lets a change to one file end another with the same text, and it has no id for the
      // files a version began with. From then on this opens the page anew.
      const owners = new Map(begin.map(({ path, objectId }) => [path, objectId]));
      let follows = at === "main";
      const lost: {
        op: ReturnType<typeof moment>;
        objectId: string;
        before: State;
        after: State;
      }[] = [];
      let sentAgain = 0;
      const change = (step: number) => {
        const objectId = next() < 0.2 ? `later-${step}` : pick([...known.keys()]);
        const states = known.get(objectId) ?? [null];
        // Often what the file is now, and otherwise what it was for a computer that is behind.
        const before = next() < 0.45 ? states.at(-1)! : pick(states);
        const path = next() < 0.4 && before ? before.path : pick(names);
        const after: State =
          before && next() < 0.2
            ? null
            : { path, body: next() < 0.6 ? (before?.body ?? "one") : pick(BODIES) };
        if (!before && !after) return null;
        const operation = !after
          ? "delete"
          : before && before.path !== after.path
            ? "rename"
            : "write";
        const to = after ?? before!;
        const op = moment(to.path, to.body, {
          originSeq: originSeq++,
          objectId,
          operation,
          versionId: at,
          ...(before ? { beforePath: before.path, beforeContent: before.body } : {}),
        });
        return { op, objectId, before, after };
      };
      for (let step = 0; step < STEPS; step += 1) {
        attempt.signal.throwIfAborted();
        // A computer that lost its place sends a change again, as another one.
        const again = lost.length > 0 && next() < 0.2;
        const made = again ? pick(lost) : change(step);
        if (!made) continue;
        const { op, objectId, before, after } = made;
        const states = known.get(objectId) ?? [null];
        const to = after ?? before!;
        const were = places();
        if (again)
          await appendLog(h, GRANTER, WORKSPACE, [{ ...op, originSeq: sentAgain++ }], {
            originId: "origin-b",
          });
        else await appendLog(h, GRANTER, WORKSPACE, [op]);
        if (JSON.stringify(places()) === JSON.stringify(were)) {
          refused += 1;
          lost.push(made);
        } else {
          taken += 1;
          if (again) takenLater += 1;
          if (before && owners.get(before.path) !== objectId) follows = false;
          if (before) owners.delete(before.path);
          if (after && [...owners.values()].includes(objectId)) follows = false;
          if (after) owners.set(after.path, objectId);
          const users = usedBy.get(to.path) ?? new Set();
          if (users.size > 0 && !users.has(objectId)) reused += 1;
          usedBy.set(to.path, users.add(objectId));
        }
        // Its computer goes on from its own change either way.
        known.set(objectId, [...states, after]);
        const label = JSON.stringify({ at, seed, step, op: op.payload });
        for (const reader of named) {
          const page = await readNamed(reader, reader.since);
          reader.since = page.nextCursor;
          expect(replayNamedShare(reader.copy, page.ops), label).toEqual(files());
        }
        for (const reader of links) {
          if (reader.current && !follows) {
            reader.copy.clear();
            reader.since = 0;
          } else if (reader.current) pages += 1;
          reader.since = await readLink(reader, reader.copy, reader.since);
          expect(shownBy(reader.copy), label).toEqual(files());
        }
      }
      const label = JSON.stringify({ at, seed });
      for (const reader of named) {
        const { ops } = await readNamed(reader, 0);
        expect(replayNamedShare(new Map(), ops), label).toEqual(files());
      }
      for (const reader of links) {
        const copy: LinkCopy = new Map();
        await readLink(reader, copy, 0);
        expect(shownBy(copy), label).toEqual(files());
      }
      attempt.signal.throwIfAborted();
      closeTestStorage(storage);
    }
    // Together the three batches must still exceed 40 of each kind and four later acceptances.
    expect(Math.min(taken, refused, reused)).toBeGreaterThanOrEqual(14);
    expect(takenLater).toBeGreaterThanOrEqual(2);
    if (at === "main") expect(pages).toBeGreaterThanOrEqual(14);
  });
});

// dohc keeps no file under some names, such as .env. No computer takes a move to one, so neither does the server.
describe("a move to a name dohc doesn't keep", () => {
  const files = (storage: SyncRelayStorage, versionId: string) =>
    storage
      .readCurrentFileState({ workspaceId: WORKSPACE, versionId, selectorPaths: [], limit: 9 })
      .files.map((file) => [file.path, file.blobSha256]);

  it.each(
    [".env", "docs/prod.env", "node_modules/a.txt", "docs/.git/a.txt"].flatMap((name) =>
      ["main", "copy"].map((at) => [name, at] as const),
    ),
  )("leaves the file where it is for everyone: %s in %s", async (name, at) => {
    const storage = await testStorage();
    const h = relay(storage);
    await claimWorkspace(h, GRANTER, WORKSPACE);
    for (const body of ["old", "new"]) await putBlob(h, GRANTER, WORKSPACE, body);
    const version = { versionId: "copy", name: "Copy", kind: "named", createdAtMs: 1 };
    const old = { objectId: "object-a", beforePath: "docs/a.txt", beforeContent: "old" };
    await appendLog(h, GRANTER, WORKSPACE, [
      logOp("version.create", { ...version, forkSnapshots: [] }),
      ...[
        moment("docs/a.txt", "old", { objectId: "object-a" }),
        moment(name, "old", { ...old, operation: "rename" }),
      ].map((op) => ({ ...op, payload: { ...op.payload, versionId: at } })),
    ]);
    const check = async (body: string) => {
      const expected = [["docs/a.txt", sha256(body)]];
      expect(files(storage, at)).toEqual(expected);
      for (const access of ["view", "edit"]) {
        const reader = `${access}-${body}`;
        const recipient = { recipientEmail: `${reader}@dohc.test`, paths: ["docs"], access };
        const versionId = at === "main" ? {} : { versionId: at };
        const shareId = await createShare(h, GRANTER, WORKSPACE, { ...recipient, ...versionId });
        const { ops, body: page } = await readLog(h, reader, shareId);
        expect([...replayNamedShare(new Map(), ops)]).toEqual(expected);
        expect(JSON.stringify(page)).not.toContain(name);
        if (access === "edit") continue;
        const capability = await openLink(h, shareId, access);
        const listed = await json(await h(linkRequest(capability, "/sync/link/current")));
        expect(listed.files).toMatchObject([{ path: "docs/a.txt", blobSha256: sha256(body) }]);
      }
    };
    await check("old");
    const saved = moment("docs/a.txt", "new", old);
    await appendLog(h, GRANTER, WORKSPACE, [
      { ...saved, payload: { ...saved.payload, versionId: at } },
    ]);
    await check("new");
  });

  // Builds from before 2026-10-18 kept .DS_Store and such, and a home sends its whole history when it connects.
  it("takes the upload of a home whose old history has one", async () => {
    const storage = await testStorage();
    const h = relay(storage);
    await claimWorkspace(h, GRANTER, WORKSPACE);
    for (const body of ["plan", "view state", "later"]) await putBlob(h, GRANTER, WORKSPACE, body);
    const finder = { objectId: "object-finder" };
    await appendLog(h, GRANTER, WORKSPACE, [
      moment("Team/plan.txt", "plan", { objectId: "object-plan" }),
      moment("Team/.DS_Store", "view state", finder),
      moment("Moved/.DS_Store", "view state", {
        ...finder,
        operation: "rename",
        beforePath: "Team/.DS_Store",
        beforeContent: "view state",
      }),
      moment("Moved/plan.txt", "plan", {
        objectId: "object-plan",
        operation: "rename",
        beforePath: "Team/plan.txt",
        beforeContent: "plan",
      }),
    ]);
    // The home goes on from there.
    await appendLog(h, GRANTER, WORKSPACE, [
      moment("Moved/plan.txt", "later", {
        objectId: "object-plan",
        beforePath: "Moved/plan.txt",
        beforeContent: "plan",
      }),
    ]);
    const expected = [["Moved/plan.txt", sha256("later")]];
    expect(files(storage, "main")).toEqual(expected);
    const shareId = await createShare(h, GRANTER, WORKSPACE, {
      recipientEmail: "edit@dohc.test",
      paths: ["Moved", "Team"],
      access: "edit",
    });
    const { ops, body } = await readLog(h, "edit", shareId);
    expect([...replayNamedShare(new Map(), ops)]).toEqual(expected);
    expect(JSON.stringify(body)).not.toContain(".DS_Store");
  });
});
