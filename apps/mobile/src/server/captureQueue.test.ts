import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  ArrangeCanvas,
  arrangeCanvas,
  insertedWidget,
  marker,
  type Layout,
} from "@dohc/workspace-contracts/canvas";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createAccount, type Account } from "./account";
import { CAPTURE_MAX_BODY_BYTES, capturePayloadBytes, createCaptureQueue } from "./captureQueue";
import { createOutbox } from "./outbox";
import { keptDisk } from "./testKeptDisk";
import {
  deferred,
  stubAccount,
  memoryStore,
  serveSessionEnd,
  testServer,
  type Answer,
} from "./testServer";

const ORIGIN = "https://dohc.example.com";
const CAPTURE_PATH = "/sync/ws-1/ops/captureInboxItem";
const okCapture = (): Answer => ({
  status: 200,
  body: {
    ok: true,
    result: {
      ok: true,
      path: "Incoming/2026-11-28-quick-note-aaaaaa.md",
      objectId: "obj-1",
      recordId: "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa",
    },
    cursor: "0.1.1",
  },
});

const waitFor = (check: () => boolean) => vi.waitUntil(check, { interval: 10, timeout: 1000 });

async function signedInAccount(
  server: ReturnType<typeof testServer>,
  options: {
    userId?: string;
    onSignOut?: Parameters<typeof createAccount>[0]["onSignOut"];
  } = {},
) {
  const userId = options.userId ?? "u-1";
  const store = memoryStore({
    origin: ORIGIN,
    userId,
    token: `tok-${userId}`,
    email: `${userId}@dohc.test`,
  });
  const account = createAccount({
    store: store.store,
    fetch: server.fetch,
    onSignOut: options.onSignOut,
  });
  await account.restore();
  return account;
}

describe("capturing from an owned canvas", () => {
  const canvas = {
    id: crypto.randomUUID(),
    objectId: "original-marker",
    roomId: "original-room",
    channelName: "Fair",
    title: "Fair",
  };
  const path = marker(canvas.id);
  const read = "/sync/ws-1/ops/readText";
  const arrange = "/sync/ws-1/ops/arrangeCanvas";
  const op = (result: unknown) => ({ status: 200, body: { ok: true, cursor: "0.1.1", result } });
  const current: Layout = {
    version: 1,
    id: canvas.id,
    channelName: canvas.channelName,
    title: "Weekend fair",
    roomId: canvas.roomId,
    cards: [],
  };
  const layout = (roomId = canvas.roomId) =>
    op({ ok: true, path, text: JSON.stringify({ ...current, roomId }) });
  function receipt(body: unknown, objectId = canvas.objectId) {
    const input = ArrangeCanvas.parse(body);
    const next = arrangeCanvas(current, input, new Map([[input.requestId, "a".repeat(43)]]));
    return op({ ok: true, path, objectId, insertedCard: insertedWidget(current, next, input) });
  }

  it("keeps the canvas through a restart and places the saved photo page, without sending its contents twice", async () => {
    const server = testServer();
    const disk = keptDisk();
    const account = await signedInAccount(server);
    const first = createCaptureQueue({ store: disk.launch() });
    const stop = first.follow(account);
    const photo = "/9j/AAAA";
    const { requestId } = await first.enqueue({
      workspaceId: "ws-1",
      kind: "link",
      url: "https://example.org/",
      body: "Booth",
      photo,
      canvas,
    });
    expect(first.state().lastEvent).toMatchObject({ kind: "queued", forPhotos: true });
    stop();
    disk.crash();
    const upload = "/sync/ws-1/ops/captureInboxPhoto";
    server.on("POST", upload, okCapture());
    server.on("POST", read, layout());
    server.on("POST", arrange, ({ body }) => receipt(body));
    const queue = createCaptureQueue({ store: disk.launch() });
    onTestFinished(queue.follow(account));
    await waitFor(() => queue.state().status === "ready");
    expect(queue.state().items[0]?.canvas).toEqual(canvas);
    queue.workspaces(["ws-2", "ws-1"], ["ws-1"]);
    await waitFor(() => queue.state().lastEvent?.kind === "saved");
    expect(server.calls.find((c) => c.path === upload)?.body).toEqual({
      requestId,
      kind: "link",
      url: "https://example.org/",
      body: "Booth",
      photo: { bytesBase64: photo },
    });
    expect(server.calls.filter((c) => c.path === arrange).map((c) => c.body)).toEqual([
      {
        id: canvas.id,
        objectId: canvas.objectId,
        roomId: canvas.roomId,
        channelName: canvas.channelName,
        requestId,
        changes: [],
        additions: [
          {
            id: requestId,
            bounds: expect.any(Object),
            source: {
              kind: "file",
              path: "Incoming/2026-11-28-quick-note-aaaaaa.md",
              objectId: "obj-1",
            },
          },
        ],
      },
    ]);
    expect(queue.state().lastEvent).toMatchObject({
      canvas: { title: "Weekend fair", placed: true },
    });
    expect(queue.state().items).toEqual([]);
  });

  it("holds a damaged destination for editing instead of silently sending to Incoming alone", async () => {
    const server = testServer();
    const disk = keptDisk();
    const account = await signedInAccount(server);
    const queue = createCaptureQueue({ store: disk.launch() });
    const stop = queue.follow(account);
    await queue.enqueue({
      workspaceId: "ws-1",
      kind: "note",
      body: "Booth",
      photo: "/9j/AAAA",
      canvas,
    });
    stop();
    disk.sql("UPDATE captures SET payload = json_remove(payload, '$.canvas.roomId')");
    disk.crash();
    const next = createCaptureQueue({ store: disk.launch() });
    onTestFinished(next.follow(account));
    next.workspaces(["ws-1"], ["ws-1"]);
    await waitFor(() => next.state().status === "ready");
    expect(next.state().items[0]).toMatchObject({ stage: "refused", body: "Booth" });
    expect(server.calls.filter((c) => c.method === "POST")).toEqual([]);
  });

  it.each([true, false])(
    "confirms placement again after restart with original marker present %s",
    async (original) => {
      const server = testServer();
      const account = await signedInAccount(server);
      const disk = keptDisk();
      const pending = deferred<Answer>();
      let applied: Layout | undefined;
      server.on("POST", CAPTURE_PATH, okCapture(), okCapture());
      server.on("POST", read, layout(), () =>
        op({ ok: true, path, text: JSON.stringify(applied) }),
      );
      server.on(
        "POST",
        arrange,
        ({ body }) => {
          const input = ArrangeCanvas.parse(body);
          applied = arrangeCanvas(current, input, new Map([[input.requestId, "a".repeat(43)]]));
          return pending.promise;
        },
        ({ body }) => {
          const input = ArrangeCanvas.parse(body);
          const replay = arrangeCanvas(
            applied!,
            input,
            new Map([[input.requestId, "a".repeat(43)]]),
          );
          if (replay !== applied || !original) return op({ ok: false });
          return op({ ok: true, path, objectId: canvas.objectId });
        },
      );
      const first = createCaptureQueue({ store: disk.launch() });
      const stop = first.follow(account);
      await first.enqueue({ workspaceId: "ws-1", kind: "note", body: "Tent", canvas });
      await waitFor(() => !!applied);
      stop();
      disk.crash();
      pending.resolve({ status: 500 });
      const queue = createCaptureQueue({ store: disk.launch() });
      onTestFinished(queue.follow(account));
      await waitFor(() => queue.state().status === "ready");
      queue.workspaces(["ws-1"], ["ws-1"]);
      await waitFor(() => queue.state().lastEvent?.kind === "saved");
      expect(queue.state().lastEvent).toMatchObject({
        canvas: { placed: original, title: original ? current.title : canvas.title },
      });
      const writes = server.calls.filter((c) => c.path === arrange);
      expect(writes).toHaveLength(2);
      expect(writes[1]!.body).toEqual(writes[0]!.body);
    },
  );

  it("cancels a pending placement when another account opens the same workspace ID", async () => {
    const server = testServer();
    const owner = (await signedInAccount(server)).state();
    const other = (await signedInAccount(server, { userId: "other" })).state();
    const account = stubAccount(owner);
    const pending = deferred<Answer>();
    server.on("POST", CAPTURE_PATH, okCapture());
    server.on("POST", read, () => pending.promise, layout());
    server.on("POST", arrange, ({ body }) => receipt(body));
    const queue = createCaptureQueue({ store: keptDisk().launch() });
    onTestFinished(queue.follow(account));
    await queue.enqueue({ workspaceId: "ws-1", kind: "note", body: "Tent", canvas });
    await waitFor(() => server.calls.some((call) => call.path === read));
    account.move(other);
    pending.resolve(layout());
    await waitFor(() => queue.state().items[0]?.stage === "queued");
    expect(server.calls.some((call) => call.path === arrange)).toBe(false);
    expect(queue.state().lastEvent).toBeNull();
    account.move(owner);
    await waitFor(() => queue.state().lastEvent?.kind === "saved");
    expect(server.calls.filter((call) => call.path === arrange)).toHaveLength(1);
    expect(server.calls.filter((call) => call.path === CAPTURE_PATH)).toHaveLength(1);
  });

  it.each(["changed Room", "lost reply", "different marker"])(
    "keeps the page in Incoming after a %s",
    async (problem) => {
      const server = testServer();
      server.on("POST", CAPTURE_PATH, okCapture());
      server.on("POST", read, layout(problem === "changed Room" ? "other" : canvas.roomId));
      server.on("POST", arrange, ({ body }) =>
        problem === "lost reply" ? "offline" : receipt(body, "other"),
      );
      const queue = createCaptureQueue({ store: keptDisk().launch() });
      onTestFinished(queue.follow(await signedInAccount(server)));
      await queue.enqueue({ workspaceId: "ws-1", kind: "note", body: "Tent", canvas });
      await waitFor(() => queue.state().lastEvent?.kind === "saved");
      expect(queue.state().lastEvent).toMatchObject({
        objectId: "obj-1",
        canvas: { placed: false },
      });
      expect(server.calls.filter((c) => c.path === arrange)).toHaveLength(
        problem === "changed Room" ? 0 : 1,
      );
      expect(server.calls.filter((c) => c.path === CAPTURE_PATH)).toHaveLength(1);
      expect(queue.state().items).toEqual([]);
    },
  );
});

describe("captureQueue durability, offline retry, 401 hold, and Sign-out wipe", () => {
  it("persists captures across crash/relaunch and retries with the exact same requestId until saved", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", CAPTURE_PATH, () => ({
      status: 503,
      body: { ok: false, code: "server_busy" },
    }));
    const account = await signedInAccount(server);
    const store1 = disk.launch();
    const q1 = createCaptureQueue({
      store: store1,
      retryMs: () => 60_000,
    });
    const stop1 = q1.follow(account);
    await waitFor(() => q1.state().status === "ready");

    const queued = await q1.enqueue({
      workspaceId: "ws-1",
      title: "Offline thought",
      body: "Remember to pack adapter",
      kind: "note",
    });
    await waitFor(() => q1.state().lastEvent?.kind === "queued");
    expect(q1.state().lastEvent?.workspaceId).toBe("ws-1");
    expect(server.calls.filter((c) => c.path === CAPTURE_PATH)).toHaveLength(1);
    expect(disk.sql("SELECT request_id, stage FROM captures")).toEqual([
      { request_id: queued.requestId, stage: "queued" },
    ]);

    // Simulate abrupt app termination while queued, then relaunch with server back online.
    stop1();
    disk.crash();

    const savedWorkspaces: string[] = [];
    server.on("POST", CAPTURE_PATH, () => okCapture());
    const store2 = disk.launch();
    const q2 = createCaptureQueue({
      store: store2,
      retryMs: () => 10,
      onSaved: (ws) => savedWorkspaces.push(ws),
    });
    const stop2 = q2.follow(account);
    await waitFor(() => q2.state().items.length === 0 && savedWorkspaces.length === 1);
    stop2();

    const sent = server.calls
      .filter((c) => c.path === CAPTURE_PATH)
      .map((c) => c.body as Record<string, unknown>);
    expect(sent).toHaveLength(2);
    expect(sent[0]?.requestId).toBe(queued.requestId);
    expect(sent[1]?.requestId).toBe(queued.requestId);
    expect(sent[1]).toMatchObject({
      title: "Offline thought",
      body: "Remember to pack adapter",
      kind: "note",
    });
    expect(savedWorkspaces).toEqual(["ws-1"]);
    expect(q2.state().lastEvent).toMatchObject({
      kind: "saved",
      workspaceId: "ws-1",
      title: "Offline thought",
      path: "Incoming/2026-11-28-quick-note-aaaaaa.md",
      objectId: "obj-1",
    });
    expect(disk.sql("SELECT request_id FROM captures")).toEqual([]);
  });

  it("identifies the home that refused a capture", async () => {
    const server = testServer();
    server.on("POST", CAPTURE_PATH, () => ({
      status: 200,
      body: {
        ok: true,
        result: { ok: false, refusal: "folder-occupied", reason: "Incoming is occupied." },
      },
    }));
    const queue = createCaptureQueue({ store: keptDisk().launch() });
    const stop = queue.follow(await signedInAccount(server));
    await queue.enqueue({ workspaceId: "ws-1", body: "Paper bags", kind: "note" });
    await waitFor(() => queue.state().lastEvent?.kind === "refused");
    expect(queue.state().lastEvent).toMatchObject({ workspaceId: "ws-1", title: "Paper bags" });
    stop();
  });

  it("keeps rows through 401 and resumes only when the same account signs back in", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", CAPTURE_PATH, () => ({
      status: 401,
      body: { ok: false, code: "unauthorized" },
    }));
    const acc1 = await signedInAccount(server, { userId: "u-1" });
    const store = disk.launch();
    const queue = createCaptureQueue({ store, retryMs: () => 5 });
    const fake = stubAccount(acc1.state());
    const stop = queue.follow(fake);
    await waitFor(() => queue.state().status === "ready");

    const item = await queue.enqueue({
      workspaceId: "ws-1",
      body: "Held across 401",
      kind: "note",
    });
    await waitFor(() => server.calls.some((c) => c.path === CAPTURE_PATH));
    fake.move({
      status: "signed-out",
      origin: ORIGIN,
      ended: true,
      forgetFailed: false,
      pendingSignOut: null,
    });
    await new Promise<void>((r) => setTimeout(r, 25));
    expect(disk.sql("SELECT request_id FROM captures")).toEqual([{ request_id: item.requestId }]);

    // Another account signing in does NOT send u-1's capture.
    const acc2 = await signedInAccount(server, { userId: "u-2" });
    server.on("POST", CAPTURE_PATH, () => okCapture());
    const callsBeforeU2 = server.calls.length;
    fake.move(acc2.state());
    await new Promise<void>((r) => setTimeout(r, 30));
    expect(server.calls.length).toBe(callsBeforeU2);
    expect(disk.sql("SELECT request_id FROM captures")).toEqual([{ request_id: item.requestId }]);

    // Same account u-1 re-signing in sends it with the exact same requestId and clears it.
    const acc1Again = await signedInAccount(server, { userId: "u-1" });
    fake.move(acc1Again.state());
    await waitFor(() => queue.state().items.length === 0);
    stop();
    const last = server.calls.filter((c) => c.path === CAPTURE_PATH).at(-1)?.body as Record<
      string,
      unknown
    >;
    expect(last?.requestId).toBe(item.requestId);
    expect(disk.sql("SELECT request_id FROM captures")).toEqual([]);
  });

  it("wipes captures and WAL bytes atomically on Sign out and blocks writes while Sign-out hold stands", async () => {
    const disk = keptDisk();
    const server = testServer();
    serveSessionEnd(server);
    server.on("POST", CAPTURE_PATH, () => ({
      status: 503,
      body: { ok: false, code: "server_busy" },
    }));
    const store = disk.launch();
    const outbox = createOutbox({ store, retryMs: () => 60_000 });
    const queue = createCaptureQueue({
      store,
      held: outbox.holding,
      retryMs: () => 60_000,
    });
    const account: Account = await signedInAccount(server, {
      onSignOut: async (leave, ending) => {
        await queue.holdForSignOut();
        try {
          await outbox.signOut(leave, ending);
        } finally {
          queue.releaseSignOut();
        }
      },
    });
    const stopOutbox = outbox.follow(account);
    const stopQueue = queue.follow(account);
    await waitFor(() => outbox.state().status === "ready" && queue.state().status === "ready");

    const secret = "TOP_SECRET_PHONE_DRAFT_99182";
    await queue.enqueue({ workspaceId: "ws-1", title: "Private", body: secret, kind: "note" });
    await waitFor(() => queue.state().lastEvent?.kind === "queued");
    expect(disk.sql("SELECT request_id FROM captures")).toHaveLength(1);

    // Failed Sign-out commit keeps Sign-out hold active so no new captures can be enqueued.
    disk.failWrites = /DELETE FROM captures/;
    await expect(account.signOut()).rejects.toThrow();
    expect(outbox.holding()).toBe(true);
    await expect(
      queue.enqueue({ workspaceId: "ws-1", body: "Should be held", kind: "note" }),
    ).rejects.toThrow();
    disk.failWrites = null;

    // Succeeding Sign-out deletes captures atomically and checkpoints WAL so zero draft bytes remain.
    await account.signOut();
    expect(disk.sql("SELECT request_id FROM captures")).toEqual([]);
    expect(queue.state().items).toEqual([]);
    const dbBytes = readFileSync(disk.path);
    const walPath = `${disk.path}-wal`;
    const walBytes = existsSync(walPath) ? readFileSync(walPath) : Buffer.alloc(0);
    expect(dbBytes.includes(Buffer.from(secret))).toBe(false);
    expect(walBytes.includes(Buffer.from(secret))).toBe(false);

    stopQueue();
    stopOutbox();
  });

  it("Sol B1: uncertain SQLite commit keeps withheld draft counted for Sign out, never sends on relaunch, and replaces in place on edit", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", CAPTURE_PATH, () => okCapture());
    const account = await signedInAccount(server);
    disk.failCommits = { match: /INSERT INTO captures/, lands: true };
    const q1 = createCaptureQueue({ store: disk.launch(), retryMs: () => 5 });
    const stop1 = q1.follow(account);
    await waitFor(() => q1.state().status === "ready");

    const draftRequestId = "draft-req-stable-1";
    await expect(
      q1.enqueue({
        workspaceId: "ws-1",
        title: "Superseded draft",
        body: "Wrong text",
        kind: "note",
        requestId: draftRequestId,
      }),
    ).rejects.toMatchObject({ kind: "uncertain" });
    disk.failCommits = null;
    // Sign-out count and recovery UI see the withheld row, and pump never sends it.
    expect(q1.signOutCount()).toBe(1);
    expect(q1.state().items).toHaveLength(1);
    expect(q1.state().items[0]).toMatchObject({
      requestId: draftRequestId,
      stage: "withheld",
      title: "Superseded draft",
    });
    await new Promise<void>((r) => setTimeout(r, 25));
    expect(server.calls.filter((c) => c.path === CAPTURE_PATH)).toHaveLength(0);

    // Relaunch before user retries still never sends the withheld draft, while exposing it for Edit/Discard.
    stop1();
    const qMid = createCaptureQueue({ store: disk.launch(), retryMs: () => 5 });
    const stopMid = qMid.follow(account);
    await waitFor(() => qMid.state().status === "ready");
    await new Promise<void>((r) => setTimeout(r, 25));
    expect(server.calls.filter((c) => c.path === CAPTURE_PATH)).toHaveLength(0);
    expect(qMid.signOutCount()).toBe(1);
    expect(qMid.state().items).toHaveLength(1);
    expect(qMid.state().items[0]).toMatchObject({
      requestId: draftRequestId,
      stage: "withheld",
    });

    // Editing and re-submitting with the same draft requestId replaces the withheld draft in place.
    await qMid.enqueue({
      workspaceId: "ws-1",
      title: "Corrected draft",
      body: "Right text",
      kind: "note",
      requestId: draftRequestId,
    });
    await waitFor(() => qMid.state().items.length === 0 && qMid.signOutCount() === 0);

    // A withheld draft can also be discarded directly through the recovery control.
    disk.sql(
      "INSERT INTO captures (origin, account_id, workspace_id, request_id, payload, stage, reason) VALUES (?, ?, ?, ?, ?, 'withheld', NULL)",
      ORIGIN,
      "u-1",
      "ws-1",
      "withheld-discard-1",
      JSON.stringify({ title: "Discard me", kind: "note" }),
    );
    stopMid();
    const qDiscard = createCaptureQueue({ store: disk.launch(), retryMs: () => 5 });
    const stopDiscard = qDiscard.follow(account);
    await waitFor(() => qDiscard.state().status === "ready");
    expect(qDiscard.state().items).toHaveLength(1);
    expect(qDiscard.state().items[0]).toMatchObject({
      requestId: "withheld-discard-1",
      stage: "withheld",
    });
    await qDiscard.discard("withheld-discard-1");
    expect(qDiscard.state().items).toEqual([]);
    expect(qDiscard.signOutCount()).toBe(0);
    stopDiscard();

    const q2 = createCaptureQueue({ store: disk.launch(), retryMs: () => 5 });
    const stop2 = q2.follow(account);
    await waitFor(() => q2.state().status === "ready");
    await new Promise<void>((r) => setTimeout(r, 25));
    stop2();

    const sent = server.calls
      .filter((c) => c.path === CAPTURE_PATH)
      .map((c) => c.body as Record<string, unknown>);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      requestId: draftRequestId,
      title: "Corrected draft",
      body: "Right text",
    });
    expect(disk.sql("SELECT request_id FROM captures")).toEqual([]);
  });

  it("replaces a draft whose uncertain commit left it queued on disk but withheld here", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", CAPTURE_PATH, () => okCapture());
    disk.failReads = /^SELECT stage/;
    disk.failCommits = { match: /stage = 'queued'/, lands: true };
    const queue = createCaptureQueue({ store: disk.launch() });
    const stop = queue.follow(await signedInAccount(server));
    const draft = { workspaceId: "ws-1", kind: "note", requestId: "r-1" } as const;
    await expect(queue.enqueue({ ...draft, body: "Wrong" })).rejects.toMatchObject({
      kind: "uncertain",
    });
    disk.failCommits = disk.failReads = null;
    expect(disk.sql("SELECT stage FROM captures")).toEqual([{ stage: "queued" }]);
    await queue.enqueue({ ...draft, body: "Right" });
    await waitFor(() => queue.state().lastEvent?.kind === "saved");
    stop();
    const sent = server.calls.filter((c) => c.path === CAPTURE_PATH).map((c) => c.body);
    expect(sent).toMatchObject([{ body: "Right" }]);
  });

  it("moves a draft to another workspace without ever leaving two that can send", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", "/sync/ws-2/ops/captureInboxItem", () => okCapture());
    server.on("POST", CAPTURE_PATH, () => okCapture());
    const account = await signedInAccount(server);
    const queue = createCaptureQueue({ store: disk.launch() });
    disk.failReads = /^SELECT stage/;
    disk.failCommits = { match: /stage = 'queued'/, lands: true };
    const stop = queue.follow(account);
    const note = { body: "Paper bags", kind: "note" } as const;
    const move = { ...note, workspaceId: "ws-2", requestId: "r-2", replaces: ["r-1"] };
    await expect(
      queue.enqueue({ ...note, workspaceId: "ws-1", requestId: "r-1" }),
    ).rejects.toMatchObject({ kind: "uncertain" });
    disk.failCommits = disk.failReads = null;
    disk.failWrites = /stage = 'queued'/;
    await expect(queue.enqueue(move)).rejects.toMatchObject({ kind: "failed" });
    disk.failWrites = null;
    // A relaunch here finds only the moved draft, which doesn't send on its own.
    expect(disk.sql("SELECT request_id, stage FROM captures")).toEqual([
      { request_id: "r-2", stage: "withheld" },
    ]);
    // As the form does when that draft is opened again: it no longer knows what it replaced.
    await queue.enqueue({ ...note, workspaceId: "ws-2", requestId: "r-2" });
    await waitFor(() => queue.state().lastEvent?.kind === "saved");
    stop();
    expect(disk.sql("SELECT request_id FROM captures")).toEqual([]);
    expect(queue.state().items).toEqual([]);
    const sent = server.calls.filter((c) => c.path.endsWith("captureInboxItem"));
    expect(sent.map((c) => c.path)).toEqual(["/sync/ws-2/ops/captureInboxItem"]);
  });

  it.each([
    ["the first commit stands", 1, true],
    ["the first commit is lost", 1, false],
    ["the second commit stands", 2, true],
    ["the second commit is lost", 2, false],
  ])(
    "never brings back a refused capture once edited, when %s unconfirmed",
    async (_, at, stands) => {
      const disk = keptDisk();
      const server = testServer();
      const refusal = { status: 400, body: { ok: false, code: "bad_request" } };
      server.on("POST", CAPTURE_PATH, refusal, okCapture());
      const account = await signedInAccount(server);
      const queue = createCaptureQueue({ store: disk.launch() });
      const stop = queue.follow(account);
      const note = { workspaceId: "ws-1", kind: "note" } as const;
      await queue.enqueue({ ...note, body: "Bags", requestId: "r-1" });
      await waitFor(() => queue.state().items[0]?.stage === "refused");
      disk.failReads = /^SELECT stage/;
      disk.failCommits = {
        match: at === 1 ? /INSERT INTO captures/ : /stage = 'queued'/,
        lands: stands,
      };
      const edited = { ...note, body: "Paper bags", requestId: "r-2" };
      await expect(queue.enqueue({ ...edited, replaces: ["r-1"] })).rejects.toMatchObject({
        kind: "uncertain",
      });
      disk.failReads = disk.failCommits = null;
      expect(queue.state().items.map((item) => item.requestId)).toEqual(["r-2"]);
      // Opened again from All work, the draft no longer says what it replaced.
      await queue.enqueue(edited);
      await waitFor(() => queue.state().lastEvent?.kind === "saved");
      stop();
      expect(disk.sql("SELECT request_id FROM captures")).toEqual([]);
      expect(server.calls.filter((c) => c.path === CAPTURE_PATH)).toHaveLength(2);
    },
  );

  it("never replaces or discards another account's capture", async () => {
    const disk = keptDisk();
    const real = disk.launch();
    await real.read("SELECT 1", []);
    disk.sql(
      "INSERT INTO captures (origin, account_id, workspace_id, request_id, payload, stage, reason) VALUES (?, 'u-2', 'ws-1', 'theirs', '{}', 'refused', NULL)",
      ORIGIN,
    );
    disk.failCommits = { match: /INSERT INTO captures/, lands: false };
    const queue = createCaptureQueue({ store: real });
    const stop = queue.follow(await signedInAccount(testServer()));
    await expect(
      queue.enqueue({
        workspaceId: "ws-1",
        body: "Mine",
        kind: "note",
        requestId: "mine",
        replaces: ["theirs"],
      }),
    ).rejects.toMatchObject({ kind: "uncertain" });
    disk.failCommits = null;
    expect(
      queue
        .state()
        .items.map((item) => item.requestId)
        .sort(),
    ).toEqual(["mine", "theirs"]);
    await queue.discard("theirs");
    expect(queue.state().items).toHaveLength(2);
    await queue.discard("mine");
    expect(disk.sql("SELECT request_id FROM captures")).toEqual([{ request_id: "theirs" }]);
    stop();
  });

  it("never lets a reused request ID replace or move another capture", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", CAPTURE_PATH, () => ({
      status: 503,
      body: { ok: false, code: "server_busy" },
    }));
    const queue = createCaptureQueue({ store: disk.launch(), retryMs: () => 60_000 });
    const stop = queue.follow(await signedInAccount(server));
    await queue.enqueue({ workspaceId: "ws-1", body: "First", kind: "note", requestId: "r-1" });
    disk.sql(
      "INSERT INTO captures (origin, account_id, workspace_id, request_id, payload, stage, reason) VALUES (?, 'u-2', 'ws-1', 'r-2', '{}', 'withheld', NULL), (?, 'u-1', 'ws-2', 'r-3', '{}', 'withheld', NULL)",
      ORIGIN,
      ORIGIN,
    );
    const rows = "SELECT account_id, workspace_id, request_id, payload, stage FROM captures";
    const before = disk.sql(rows);
    for (const requestId of ["r-1", "r-2", "r-3"])
      await expect(
        queue.enqueue({ workspaceId: "ws-1", body: "Second", kind: "note", requestId }),
      ).rejects.toThrow();
    expect(disk.sql(rows)).toEqual(before);
    expect(queue.state().items).toMatchObject([{ requestId: "r-1", body: "First" }]);
    stop();
  });

  it("B4: measures serialized JSON request bytes so quote-heavy notes cannot exceed relay body limit", () => {
    const quotes = '"'.repeat(140_000);
    expect(capturePayloadBytes({ body: quotes, kind: "note" })).toBeGreaterThan(
      CAPTURE_MAX_BODY_BYTES,
    );
    expect(capturePayloadBytes({ body: "Short note", kind: "note" })).toBeLessThan(
      CAPTURE_MAX_BODY_BYTES,
    );
  });
});

describe("a capture's photo", () => {
  const PHOTO_PATH = "/sync/ws-1/ops/captureInboxPhoto";
  const jpeg = (seed: string, chars = 4_000) => `/9j/${seed.repeat(chars)}`;
  const photos = (disk: ReturnType<typeof keptDisk>) =>
    disk.sql("SELECT request_id FROM capture_photos ORDER BY request_id").map((r) => r.request_id);
  const captures = (disk: ReturnType<typeof keptDisk>) =>
    disk.sql("SELECT request_id, stage FROM captures ORDER BY sequence");

  async function phone(disk: ReturnType<typeof keptDisk>, server: ReturnType<typeof testServer>) {
    const queue = createCaptureQueue({ store: disk.launch(), retryMs: () => 60_000 });
    queue.follow(await signedInAccount(server));
    await waitFor(() => queue.state().status === "ready");
    return queue;
  }

  it("is kept with its note through a crash, waits for a server that takes photos, and goes whole", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", CAPTURE_PATH, () => okCapture());
    server.on("POST", PHOTO_PATH, () => okCapture());
    const first = await phone(disk, server);
    first.workspaces(["ws-1"], []);
    const photo = { workspaceId: "ws-1", body: "Stall", kind: "note", photo: jpeg("a") } as const;
    await first.enqueue({ ...photo, requestId: "r-photo" });
    expect(first.state().lastEvent).toMatchObject({ kind: "queued", forPhotos: true });
    // Text for the same home isn't held up by it.
    await first.enqueue({ workspaceId: "ws-1", body: "Words", kind: "note", requestId: "r-text" });
    await waitFor(() => captures(disk).length === 1);
    expect(server.calls.filter((call) => call.path === PHOTO_PATH)).toEqual([]);
    disk.crash();

    const second = await phone(disk, server);
    expect(second.state().items).toMatchObject([{ requestId: "r-photo", stage: "queued" }]);
    second.workspaces(["ws-1"], ["ws-1"]);
    await waitFor(() => captures(disk).length === 0);
    expect(server.calls.filter((call) => call.path === PHOTO_PATH).map((c) => c.body)).toEqual([
      { body: "Stall", kind: "note", requestId: "r-photo", photo: { bytesBase64: jpeg("a") } },
    ]);
    expect(photos(disk)).toEqual([]);
  });

  it("is never sent as its words alone once the phone can't read what it kept", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", PHOTO_PATH, () => okCapture());
    const queue = await phone(disk, server);
    for (const [id, damage] of [
      ["r-gone", "DELETE FROM capture_photos WHERE request_id = 'r-gone'"],
      ["r-other", "UPDATE capture_photos SET bytes = '/9j/other' WHERE request_id = 'r-other'"],
    ] as const) {
      await queue.enqueue({ workspaceId: "ws-1", kind: "note", photo: jpeg("b"), requestId: id });
      disk.sql(damage);
    }
    queue.workspaces(["ws-1"], ["ws-1"]);
    await waitFor(() => queue.state().items.every((item) => item.stage === "refused"));
    expect(server.calls.filter((call) => call.method === "POST")).toEqual([]);
  });

  it("goes with the draft it replaces, a discard and Sign out, and another account's stays", async () => {
    const disk = keptDisk();
    const server = testServer();
    const queue = await phone(disk, server);
    const photo = { workspaceId: "ws-1", kind: "note", photo: jpeg("c") } as const;
    disk.failCommits = { match: /stage = 'queued'/, lands: false };
    await expect(queue.enqueue({ ...photo, requestId: "r-1" })).rejects.toThrow();
    disk.failCommits = null;
    expect(await queue.readPhoto("r-1")).toBe(jpeg("c"));
    await queue.enqueue({ ...photo, photo: jpeg("d"), requestId: "r-2", replaces: ["r-1"] });
    expect(photos(disk)).toEqual(["r-2"]);
    expect(await queue.readPhoto("r-2")).toBe(jpeg("d"));
    await queue.discard("r-2");
    expect([photos(disk), captures(disk)]).toEqual([[], []]);

    await queue.enqueue({ ...photo, requestId: "r-3" });
    disk.sql(
      "INSERT INTO capture_photos VALUES ('theirs', ?, 'u-2', 'ws-9', '/9j/x') RETURNING 1",
      ORIGIN,
    );
    const outbox = createOutbox({ store: disk.launch() });
    await outbox.signOut(async () => undefined, { origin: ORIGIN, userId: "u-1" });
    expect(photos(disk)).toEqual(["theirs"]);
  });

  it.each(["$.photo.sha256", "$.photo"])("is refused with its note without %s", async (lost) => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", CAPTURE_PATH, () => okCapture());
    const first = await phone(disk, server);
    await first.enqueue({ workspaceId: "ws-1", body: "Stall", kind: "note", photo: jpeg("g") });
    disk.crash();
    disk.sql("UPDATE captures SET payload = json_remove(payload, ?)", lost);
    const second = await phone(disk, server);
    second.workspaces(["ws-1"], ["ws-1"]);
    await waitFor(() => second.state().items[0]?.stage === "refused");
    expect(server.calls.filter((call) => call.method === "POST")).toEqual([]);
  });

  it("is saved once its server has it, however its rows go", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", PHOTO_PATH, () => okCapture());
    const queue = createCaptureQueue({ store: disk.launch(), retryMs: () => 1 });
    queue.follow(await signedInAccount(server));
    queue.workspaces(["ws-1"], ["ws-1"]);
    disk.failCommits = { match: /DELETE FROM captures/, lands: true };
    await queue.enqueue({ workspaceId: "ws-1", kind: "note", photo: jpeg("h") });
    await new Promise((resolve) => setTimeout(resolve, 50));
    disk.failCommits = null;
    await waitFor(() => queue.state().items.length === 0);
    expect(queue.state().lastEvent).toMatchObject({ kind: "saved", title: "Photo" });
    expect(server.calls.filter((call) => call.path === PHOTO_PATH)).toHaveLength(1);
  });

  it("is only cleaned up after a session that ended between its save and its rows' delete", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", PHOTO_PATH, () => okCapture());
    const queue = createCaptureQueue({ store: disk.launch(), retryMs: () => 5 });
    const signedIn = (await signedInAccount(server)).state();
    const account = stubAccount(signedIn);
    queue.follow(account);
    await waitFor(() => queue.state().status === "ready");
    queue.workspaces(["ws-1"], ["ws-1"]);
    // The first delete lands and reports a failure, and none after it gets through before the session ends.
    disk.failCommits = { match: /DELETE FROM captures/, lands: true };
    await queue.enqueue({ workspaceId: "ws-1", kind: "note", photo: jpeg("m") });
    await waitFor(() => captures(disk).length === 0);
    disk.failWrites = /DELETE FROM captures/;
    account.move({
      status: "signed-out",
      origin: ORIGIN,
      ended: true,
      forgetFailed: false,
      pendingSignOut: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    disk.failWrites = null;
    disk.failCommits = null;
    account.move((await signedInAccount(server)).state());
    await waitFor(() => queue.state().items.length === 0);
    expect(queue.state().lastEvent).toMatchObject({ kind: "saved" });
    expect(server.calls.filter((call) => call.path === PHOTO_PATH)).toHaveLength(1);
  });

  it("never goes once it is being discarded, even when its home starts taking photos", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", PHOTO_PATH, () => okCapture());
    let finish = () => {};
    const busy = new Promise<void>((resolve) => (finish = resolve));
    const queue = createCaptureQueue({
      store: disk.launch(),
      digest: async (text) => {
        if (text === jpeg("o")) await busy;
        return createHash("sha256").update(text).digest("hex");
      },
    });
    queue.follow(await signedInAccount(server));
    await waitFor(() => queue.state().status === "ready");
    queue.workspaces(["ws-1"], []);
    const photo = { workspaceId: "ws-1", kind: "note" } as const;
    await queue.enqueue({ ...photo, photo: jpeg("n"), requestId: "r-1" });
    // Its rows' delete waits behind another photo being kept.
    const other = queue.enqueue({ ...photo, workspaceId: "ws-2", photo: jpeg("o") });
    const discarded = queue.discard("r-1");
    queue.workspaces(["ws-1"], ["ws-1"]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    finish();
    await Promise.all([other, discarded]);
    expect(queue.state().items.map((item) => item.workspaceId)).toEqual(["ws-2"]);
    expect(server.calls.filter((call) => call.method === "POST")).toEqual([]);
  });

  it("stays unsent when its discard fails, however often it was pressed, until one goes through", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", PHOTO_PATH, () => okCapture());
    const queue = await phone(disk, server);
    queue.workspaces(["ws-1"], []);
    const photo = { workspaceId: "ws-1", kind: "note", photo: jpeg("p") } as const;
    await queue.enqueue({ ...photo, requestId: "r-1" });
    disk.failWrites = /DELETE FROM captures/;
    const presses = [queue.discard("r-1"), queue.discard("r-1")];
    queue.workspaces(["ws-1"], ["ws-1"]);
    for (const press of presses) await expect(press).rejects.toThrow();
    queue.wake();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(queue.state().items).toMatchObject([{ requestId: "r-1", stage: "withheld" }]);
    // Nor after a relaunch, which knows only what reached the disk.
    disk.crash();
    disk.failWrites = null;
    const next = await phone(disk, server);
    next.workspaces(["ws-1"], ["ws-1"]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(next.state().items).toMatchObject([
      {
        requestId: "r-1",
        stage: "withheld",
        reason: expect.stringContaining("won't send it again"),
      },
    ]);
    await next.discard("r-1");
    expect([next.state().items, photos(disk)]).toEqual([[], []]);
    expect(server.calls.filter((call) => call.method === "POST")).toEqual([]);
  });

  it("never says it won't be sent while the disk would still send it, however often its discard fails", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", PHOTO_PATH, () => okCapture());
    const queue = await phone(disk, server);
    queue.workspaces(["ws-1"], []);
    const photo = { workspaceId: "ws-1", kind: "note", photo: jpeg("p") } as const;
    await queue.enqueue({ ...photo, requestId: "r-1" });
    disk.failWrites = /captures/;
    for (let press = 0; press < 2; press += 1) {
      await expect(queue.discard("r-1")).rejects.toThrow();
      expect(captures(disk)).toEqual([{ request_id: "r-1", stage: "queued" }]);
      expect(queue.state().items[0]?.reason).toContain("may be sent later");
    }
    // Once the disk takes the first write, a relaunch doesn't send it either.
    disk.failWrites = /DELETE FROM captures/;
    await expect(queue.discard("r-1")).rejects.toThrow();
    expect(queue.state().items[0]?.reason).toContain("won't send it again");
    expect(captures(disk)).toEqual([{ request_id: "r-1", stage: "withheld" }]);
  });

  it("doesn't go after a relaunch when its discard fails and an uncertain Add had left it queued", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", PHOTO_PATH, () => okCapture());
    const queue = await phone(disk, server);
    queue.workspaces(["ws-1"], []);
    disk.failCommits = { match: /UPDATE captures SET stage = 'queued'/, lands: true };
    disk.failReads = /SELECT stage FROM captures/;
    const photo = { workspaceId: "ws-1", kind: "note", photo: jpeg("p") } as const;
    await expect(queue.enqueue({ ...photo, requestId: "r-1" })).rejects.toThrow();
    expect(queue.state().items).toMatchObject([{ requestId: "r-1", stage: "withheld" }]);
    expect(captures(disk)).toEqual([{ request_id: "r-1", stage: "queued" }]);
    disk.failCommits = null;
    disk.failReads = null;
    disk.failWrites = /DELETE FROM captures/;
    await expect(queue.discard("r-1")).rejects.toThrow();
    expect(queue.state().items[0]?.reason).toContain("won't send it again");
    disk.crash();
    disk.failWrites = null;
    const next = await phone(disk, server);
    next.workspaces(["ws-1"], ["ws-1"]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(next.state().items).toMatchObject([{ requestId: "r-1", stage: "withheld" }]);
    expect(server.calls.filter((call) => call.method === "POST")).toEqual([]);
  });

  it.each(["lands", "fails"])(
    "keeps an edit added while its discard is under way, when that %s",
    async (outcome) => {
      const disk = keptDisk();
      const server = testServer();
      const queue = await phone(disk, server);
      queue.workspaces(["ws-1"], []);
      const photo = {
        workspaceId: "ws-1",
        kind: "note",
        photo: jpeg("p"),
        requestId: "r-1",
      } as const;
      disk.failWrites = /UPDATE captures SET stage = 'queued'/;
      await expect(queue.enqueue(photo)).rejects.toThrow();
      disk.failWrites = outcome === "fails" ? /DELETE FROM captures / : null;
      const release = disk.holdCommits();
      const discarded = queue.discard("r-1").catch(() => undefined);
      await waitFor(() => disk.waiting() === 1);
      const added = queue.enqueue({ ...photo, body: "Edited" });
      release();
      await Promise.all([discarded, added]);
      expect(captures(disk)).toEqual([{ request_id: "r-1", stage: "queued" }]);
      expect(photos(disk)).toEqual(["r-1"]);
      expect(queue.state().items).toMatchObject([
        { requestId: "r-1", stage: "queued", body: "Edited", reason: null },
      ]);
    },
  );

  it("says it may be in Incoming when it was being sent as its discard failed", async () => {
    const disk = keptDisk();
    const server = testServer();
    // The server has it, and its answer never comes.
    server.on("POST", PHOTO_PATH, () => new Promise<never>(() => undefined));
    const queue = await phone(disk, server);
    queue.workspaces(["ws-1"], ["ws-1"]);
    await queue.enqueue({ workspaceId: "ws-1", kind: "note", photo: jpeg("p"), requestId: "r-1" });
    const sent = () => server.calls.filter((call) => call.path === PHOTO_PATH).length;
    await waitFor(() => sent() === 1);
    disk.failWrites = /DELETE FROM captures/;
    await expect(queue.discard("r-1")).rejects.toThrow();
    expect(queue.state().items).toMatchObject([
      { stage: "withheld", reason: expect.stringContaining("may already be in Incoming") },
    ]);
    queue.wake();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent()).toBe(1);
  });

  it("rests after a failed try, so another home's goes, and stops where photos are no longer taken", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on("POST", PHOTO_PATH, () => ({
      status: 503,
      body: { ok: false, code: "server_busy" },
    }));
    server.on("POST", "/sync/ws-2/ops/captureInboxPhoto", () => okCapture());
    const queue = await phone(disk, server);
    queue.workspaces(["ws-1", "ws-2"], ["ws-1", "ws-2"]);
    await queue.enqueue({ workspaceId: "ws-1", kind: "note", photo: jpeg("i"), requestId: "r-1" });
    await queue.enqueue({ workspaceId: "ws-2", kind: "note", photo: jpeg("j"), requestId: "r-2" });
    await waitFor(() => captures(disk).length === 1);
    expect(captures(disk)).toEqual([{ request_id: "r-1", stage: "queued" }]);
    const sent = () => server.calls.filter((call) => call.path === PHOTO_PATH).length;
    expect(sent()).toBe(1);
    queue.workspaces(["ws-1", "ws-2"], ["ws-2"]);
    queue.wake();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent()).toBe(1);
    queue.workspaces(["ws-1", "ws-2"], ["ws-1", "ws-2"]);
    await waitFor(() => sent() === 2);
  });

  it("waits 150 s for the server's answer, then goes again under the same request id", async () => {
    const disk = keptDisk();
    const server = testServer();
    server.on(
      "POST",
      PHOTO_PATH,
      () => new Promise<never>(() => undefined),
      () => okCapture(),
    );
    const queue = await phone(disk, server);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const sent = () => server.calls.filter((call) => call.path === PHOTO_PATH);
    // The kept photo is read off the fake clock.
    const until = async (check: () => boolean) => {
      while (!check()) await new Promise<void>((resolve) => setImmediate(resolve));
    };
    queue.workspaces(["ws-1"], ["ws-1"]);
    await queue.enqueue({ workspaceId: "ws-1", kind: "note", photo: jpeg("s"), requestId: "r-1" });
    await until(() => sent().length === 1);
    await vi.advanceTimersByTimeAsync(149_000);
    expect(sent().map((call) => call.signal.aborted)).toEqual([false]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent()[0]!.signal.aborted).toBe(true);
    await until(() => queue.state().items[0]?.stage === "queued");
    await vi.advanceTimersByTimeAsync(60_000);
    await until(() => captures(disk).length === 0);
    expect(sent().map((call) => call.body)).toEqual([
      expect.objectContaining({ requestId: "r-1" }),
      expect.objectContaining({ requestId: "r-1" }),
    ]);
  });

  it("is still read after a replacement that never landed, and only by its own account", async () => {
    const disk = keptDisk();
    const server = testServer();
    const queue = createCaptureQueue({ store: disk.launch(), retryMs: () => 60_000 });
    const account = stubAccount((await signedInAccount(server)).state());
    queue.follow(account);
    await waitFor(() => queue.state().status === "ready");
    const photo = { workspaceId: "ws-1", kind: "note", photo: jpeg("k") } as const;
    disk.failCommits = { match: /stage = 'queued'/, lands: false };
    await expect(queue.enqueue({ ...photo, requestId: "r-1" })).rejects.toThrow();
    disk.failCommits = { match: /INSERT INTO capture_photos/, lands: false };
    const again = { ...photo, requestId: "r-2", replaces: ["r-1"] };
    await expect(queue.enqueue(again)).rejects.toThrow();
    disk.failCommits = null;
    expect(queue.state().items.map((item) => item.requestId)).toEqual(["r-2"]);
    expect(await queue.readPhoto("r-2")).toBe(jpeg("k"));
    disk.failReads = /capture_photos/;
    await expect(queue.readPhoto("r-2")).rejects.toThrow();
    disk.failReads = null;
    account.move((await signedInAccount(server, { userId: "u-2" })).state());
    expect(await queue.readPhoto("r-2")).toBeNull();
  });

  it("goes one at a time, and past one whose home can't take it", async () => {
    const disk = keptDisk();
    const server = testServer();
    let answer = () => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    server.on("POST", PHOTO_PATH, async () => {
      await held;
      return okCapture();
    });
    server.on("POST", "/sync/ws-2/ops/captureInboxPhoto", () => okCapture());
    const queue = await phone(disk, server);
    for (const [workspaceId, requestId] of [
      ["ws-old", "r-old"],
      ["ws-1", "r-1"],
      ["ws-2", "r-2"],
    ] as const)
      await queue.enqueue({ workspaceId, requestId, kind: "note", photo: jpeg("e") });
    queue.workspaces(["ws-old", "ws-1", "ws-2"], ["ws-1", "ws-2"]);
    const sent = () => server.calls.filter((call) => call.method === "POST").map((c) => c.path);
    await waitFor(() => sent().length === 1);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent()).toEqual([PHOTO_PATH]);
    answer();
    await waitFor(() => captures(disk).length === 1);
    expect(sent()).toEqual([PHOTO_PATH, "/sync/ws-2/ops/captureInboxPhoto"]);
    expect(captures(disk)).toEqual([{ request_id: "r-old", stage: "queued" }]);
  });

  it("keeps nothing that isn't a JPEG within Incoming's limit", async () => {
    const disk = keptDisk();
    const queue = await phone(disk, testServer());
    const most = 5 * 1024 * 1024;
    const over = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(most - 3)]);
    for (const photo of [
      "iVBORw0KGgo",
      over.toString("base64"),
      jpeg("f", 4 * Math.ceil((5 * 1024 * 1024) / 3)),
    ])
      await expect(queue.enqueue({ workspaceId: "ws-1", kind: "note", photo })).rejects.toThrow();
    expect([photos(disk), captures(disk)]).toEqual([[], []]);
    const whole = over.subarray(0, most).toString("base64");
    await queue.enqueue({ workspaceId: "ws-1", kind: "note", photo: whole, requestId: "r-most" });
    expect(photos(disk)).toEqual(["r-most"]);
  });
});
