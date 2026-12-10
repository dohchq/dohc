import { it, expect, vi } from "vitest";
import {
  MessageChannel as NodeMessageChannel,
  type MessagePort as NodeMessagePort,
} from "node:worker_threads";
import { once } from "node:events";
import {
  attachAppCollectionBroker,
  type AppBrokerHostActions,
  type AppBrokerLimits,
} from "@dohc/app-browser/broker";

function harness(
  send: (
    body: unknown,
    signal: AbortSignal,
    request: { activated: boolean },
  ) => Promise<Response> = async (body) => Response.json(body),
  limits?: AppBrokerLimits,
  hostActions?: AppBrokerHostActions,
) {
  vi.stubGlobal("MessageChannel", NodeMessageChannel);
  const frame = new EventTarget();
  let port!: NodeMessagePort;
  Object.assign(frame, {
    contentWindow: {
      postMessage(message: unknown, target: string, ports: NodeMessagePort[]) {
        expect(message).toEqual({
          kind: "dohc-app-channel",
          version: 1,
          budget: {
            maxInFlight: 4,
            calls: { burst: 30, refillMs: 2000 },
            files: { burst: 120, refillMs: 250 },
          },
        });
        expect(target).toBe("*");
        expect(ports).toHaveLength(1);
        port = ports[0]!;
      },
    },
  });
  const lifetime = new AbortController();
  attachAppCollectionBroker(
    frame as HTMLIFrameElement,
    send,
    lifetime.signal,
    undefined,
    limits,
    hostActions,
  );
  frame.dispatchEvent(new Event("load"));
  const request = (body: unknown) => {
    const response = once(port, "message");
    port.postMessage(body);
    return response.then(([value]) => value);
  };
  return {
    frame,
    port,
    lifetime,
    request,
    close() {
      lifetime.abort();
      vi.unstubAllGlobals();
    },
  };
}

const collectionTable = "00000000-0000-4000-8000-000000000001";

it("returns false without a host action and rejects extra openCollection keys", async () => {
  const activation = { isActive: false };
  vi.stubGlobal("navigator", { userActivation: activation });
  const send = vi.fn(async () => Response.json(true));
  const f = harness(send);
  const body = { id: "open", op: "host.openCollection", table: collectionTable };
  try {
    activation.isActive = true;
    expect(await f.request(body)).toEqual({ id: "open", ok: true, value: false });
    for (const extra of [
      { path: "data/dataset.json" },
      { "dataset,history": 1 },
      { history: "yes" },
      ...[7.5, 2 ** 53, "", "x".repeat(1025), null, [7]].map((record) => ({ record })),
      { record: 7, history: true },
    ])
      expect(await f.request({ ...body, ...extra })).toEqual({
        id: "open",
        ok: false,
        status: 400,
      });
    expect(send).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});

it("requires frame activation and refuses overlapping and recent Collection opens", async () => {
  let active = false;
  vi.stubGlobal("navigator", {
    userActivation: {
      get isActive() {
        return active;
      },
    },
  });
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const pending = Promise.withResolvers<boolean>();
  const started = Promise.withResolvers<void>();
  const openCollection = vi.fn(() => {
    started.resolve();
    return pending.promise;
  });
  const f = harness(undefined, undefined, { openCollection });
  const body = {
    id: "open",
    op: "host.openCollection",
    table: collectionTable,
    dataset: "orders",
    history: true,
  };
  try {
    expect(await f.request(body)).toMatchObject({ value: false });
    expect(openCollection).not.toHaveBeenCalled();
    active = true;
    f.port.postMessage(body);
    await started.promise;
    expect(openCollection).toHaveBeenCalledExactlyOnceWith(
      { table: collectionTable, history: true, dataset: "orders" },
      { activated: true },
    );
    now += 1_000;
    expect(await f.request({ ...body, id: "overlap" })).toMatchObject({ value: false });
    const accepted = once(f.port, "message");
    pending.resolve(true);
    expect(await accepted).toEqual([{ id: "open", ok: true, value: true }]);
    openCollection.mockRejectedValueOnce(new Error("closed"));
    expect(await f.request({ ...body, id: "closed" })).toMatchObject({ value: false });
    now += 999;
    expect(await f.request({ ...body, id: "recent" })).toMatchObject({ value: false });
    expect(openCollection).toHaveBeenCalledTimes(2);
  } finally {
    f.close();
    clock.mockRestore();
  }
});

it("passes the record an app asks to edit to the host action", async () => {
  const activation = { isActive: false };
  vi.stubGlobal("navigator", { userActivation: activation });
  const openCollection = vi.fn(async () => true);
  const f = harness(undefined, undefined, { openCollection });
  const body = { id: "open", op: "host.openCollection", table: collectionTable, record: 7 };
  try {
    expect(await f.request(body)).toMatchObject({ value: false });
    activation.isActive = true;
    expect(await f.request(body)).toEqual({ id: "open", ok: true, value: true });
    expect(openCollection).toHaveBeenCalledExactlyOnceWith(
      { table: collectionTable, history: false, record: 7 },
      { activated: true },
    );
  } finally {
    f.close();
  }
});
it("forwards collection list/create and returns data without session material", async () => {
  const calls: unknown[] = [];
  const f = harness(async (body) => {
    calls.push(body);
    return Response.json({ records: [], nextPath: null });
  });
  try {
    expect(await f.request({ id: "list", op: "collection.list", limit: 50 })).toEqual({
      id: "list",
      ok: true,
      value: { records: [], nextPath: null },
    });
    expect(
      (
        await f.request({
          id: "create",
          op: "collection.create",
          idempotencyKey: "vote",
          fields: { destination: "Tokyo" },
        })
      ).ok,
    ).toBe(true);
    expect(await f.request({ id: "fetch", op: "fetch", url: "https://private" })).toEqual({
      id: "fetch",
      ok: false,
      status: 400,
    });
    expect(
      await f.request({ id: "extra", op: "collection.list", limit: 1, authorityRevision: 99 }),
    ).toEqual({ id: "extra", ok: false, status: 400 });
    expect(calls).toHaveLength(2);
  } finally {
    f.close();
  }
});
it("reports the bootstrap window activation and refuses one the app sends", async () => {
  // The page opened already activated, as a browser can open it.
  let isActive = true;
  vi.stubGlobal("navigator", {
    userActivation: {
      get isActive() {
        return isActive;
      },
    },
  });
  const seen: unknown[] = [];
  const f = harness(async (_body, _signal, request) => {
    seen.push(request.activated);
    return Response.json({});
  });
  try {
    expect((await f.request({ id: "opened", op: "collection.list", limit: 1 })).ok).toBe(true);
    isActive = false;
    expect((await f.request({ id: "idle", op: "collection.list", limit: 1 })).ok).toBe(true);
    isActive = true;
    expect((await f.request({ id: "pressed", op: "collection.list", limit: 1 })).ok).toBe(true);
    isActive = false;
    expect(
      (
        await f.request({
          id: "claimed",
          op: "collection.create",
          idempotencyKey: "vote",
          fields: { destination: "Tokyo" },
          activated: true,
        })
      ).status,
    ).toBe(400);
    expect(seen).toEqual([false, false, true]);
  } finally {
    f.close();
  }
});
it("hands the host the JSON it measured and enforces response caps while streaming", async () => {
  const sent: [string, string | undefined][] = [];
  let pulledAfterCap = false;
  const f = harness(async (body, _signal, request: { activated: boolean; bodyJson?: string }) => {
    const { id } = body as { id: string };
    sent.push([JSON.stringify(id === "upload" ? undefined : body), request.bodyJson]);
    if (id === "declared") {
      const payload = JSON.stringify({ rows: ["é"] });
      return new Response(payload, {
        headers: {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload)),
        },
      });
    }
    if (id === "understated") {
      let step = 0;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            step++;
            if (step <= 2) controller.enqueue(new Uint8Array(512 * 1024));
            else if (step === 3) controller.enqueue(new Uint8Array(1024));
            else {
              pulledAfterCap = true;
              controller.close();
            }
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(stream, {
        headers: { "content-type": "application/json", "content-length": "2" },
      });
    }
    return Response.json({ rows: ["streamed"] });
  });
  try {
    const list = (id: string) => f.request({ id, op: "collection.list", limit: 1 });
    expect(await list("declared")).toEqual({ id: "declared", ok: true, value: { rows: ["é"] } });
    expect(await list("streamed")).toEqual({
      id: "streamed",
      ok: true,
      value: { rows: ["streamed"] },
    });
    // A reply past its cap stops reading as soon as the cap is crossed even if Content-Length lied.
    expect((await list("understated")).status).toBe(503);
    expect(pulledAfterCap).toBe(false);
    // An upload's bytes are not in its JSON, so the host builds its own request.
    await f.request({
      id: "upload",
      op: "backend.upload",
      idempotencyKey: "upload-1",
      name: "receipt.pdf",
      contentType: "application/pdf",
      bytes: new Uint8Array([37, 80, 68, 70]).buffer,
    });
    expect(sent).toHaveLength(4);
    for (const [json, bodyJson] of sent) expect(bodyJson).toBe(json);
  } finally {
    f.close();
  }
});
it("forwards backend operations, uploads, and file reads while rejecting supplied authority", async () => {
  const calls: unknown[] = [];
  const f = harness(async (body) => {
    calls.push(body);
    return Response.json({ result: null });
  });
  try {
    const invoke = {
      id: "invoke",
      op: "backend.invoke",
      operation: "register",
      idempotencyKey: "attempt-1",
      input: {},
    };
    const uploadBytes = new Uint8Array([37, 80, 68, 70]).buffer;
    const upload = {
      id: "upload",
      op: "backend.upload",
      idempotencyKey: "upload-1",
      name: "receipt.pdf",
      contentType: "application/pdf",
      bytes: uploadBytes,
    };
    const file = {
      id: "file",
      op: "backend.file",
      fileId: "file_0123456789abcdef",
      operation: "receipt.read",
      input: {},
    };
    const attempt = {
      id: "attempt",
      op: "backend.attempt",
      operation: "register",
      request: { action: "get" },
    };
    for (const body of [invoke, upload, attempt]) expect((await f.request(body)).ok).toBe(true);
    for (const body of [
      { ...invoke, caller: { kind: "owner" } },
      { ...upload, path: "private" },
      { ...file, authorityRevision: 1 },
    ])
      expect((await f.request(body)).status).toBe(400);
    expect((await f.request({ ...attempt, principalKey: "other" })).status).toBe(400);
    expect(calls).toEqual([invoke, upload, attempt]);
  } finally {
    f.close();
  }
});
it("uses bounded binary file budgets without widening operation replies", async () => {
  const largeBytes = new Uint8Array(15 * 1024 * 1024);
  largeBytes.set([37, 80, 68, 70, 45]);
  const fileMeta = {
    fileId: "file_0123456789abcdef",
    name: "report.pdf",
    contentType: "application/pdf",
    byteLength: largeBytes.byteLength,
    sha256: "a".repeat(64),
  };
  const f = harness(async (body) => {
    const req = body as { op?: string };
    if (req.op === "backend.file") {
      return new Response(largeBytes, {
        headers: {
          "content-type": "application/octet-stream",
          "x-dohc-app-file": encodeURIComponent(JSON.stringify(fileMeta)),
        },
      });
    }
    if (req.op === "backend.invoke") return Response.json({ text: "A".repeat(2 * 1024 * 1024) });
    return Response.json({ file: fileMeta, replayed: false });
  });
  try {
    const fileRes = (await f.request({
      id: "file",
      op: "backend.file",
      fileId: "file_0123456789abcdef",
      operation: "receipt.read",
      input: {},
    })) as { ok: boolean; value?: { file: typeof fileMeta; bytes: ArrayBuffer } };
    expect(fileRes.ok).toBe(true);
    expect(fileRes.value?.file).toEqual(fileMeta);
    expect(fileRes.value?.bytes).toBeInstanceOf(ArrayBuffer);
    expect(fileRes.value?.bytes.byteLength).toBe(largeBytes.byteLength);
    expect(
      (
        await f.request({
          id: "invoke",
          op: "backend.invoke",
          operation: "read",
          idempotencyKey: "read-1",
          input: {},
        })
      ).status,
    ).toBe(503);
    expect(
      (
        await f.request({
          id: "large",
          op: "backend.invoke",
          operation: "read",
          idempotencyKey: "read-1",
          input: "x".repeat(128 * 1024),
        })
      ).status,
    ).toBe(413);
    expect(
      (
        await f.request({
          id: "upload",
          op: "backend.upload",
          idempotencyKey: "upload-1",
          name: "file",
          contentType: "application/pdf",
          bytes: new Uint8Array(15 * 1024 * 1024).buffer,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await f.request({
          id: "oversize",
          op: "backend.upload",
          idempotencyKey: "upload-2",
          name: "file",
          contentType: "application/pdf",
          bytes: new Uint8Array(20 * 1024 * 1024 + 1).buffer,
        })
      ).status,
    ).toBe(413);
  } finally {
    f.close();
  }
});
it("bounds backend workflow bursts while preserving the collection budget", async () => {
  const f = harness();
  try {
    for (let index = 0; index < 30; index++)
      expect(
        (
          await f.request({
            id: "u" + index,
            op: "backend.upload",
            idempotencyKey: "upload-" + index,
            name: "file",
            contentType: "application/pdf",
            bytes: new Uint8Array([37, 80, 68, 70]).buffer,
          })
        ).ok,
      ).toBe(true);
    for (let index = 0; index < 12; index++)
      expect((await f.request({ id: "c" + index, op: "collection.list", limit: 1 })).ok).toBe(true);
    expect((await f.request({ id: "list", op: "collection.list", limit: 1 })).status).toBe(429);
    expect(
      (
        await f.request({
          id: "invoke",
          op: "backend.invoke",
          operation: "register",
          idempotencyKey: "attempt-1",
          input: {},
        })
      ).status,
    ).toBe(429);
    const read = (index: number) =>
      f.request({
        id: "f" + index,
        op: "backend.file",
        fileId: "file_0123456789abcdef",
        operation: "photo",
        input: { index },
      });
    for (let index = 0; index < 120; index++) expect((await read(index)).status).not.toBe(429);
    expect(await read(120)).toMatchObject({
      status: 429,
      error: {
        code: "rate_limited",
        message: expect.stringContaining("120 of 120 file requests used"),
      },
    });
  } finally {
    f.close();
  }
});
it("bounds requests, pending messages and repeated request ids", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = harness(async () => {
    await held;
    return Response.json({});
  });
  try {
    expect(
      await f.request({
        id: "large",
        op: "collection.create",
        idempotencyKey: "vote",
        fields: { text: "x".repeat(17000) },
      }),
    ).toEqual({ id: "large", ok: false, status: 413 });
    f.port.postMessage({ id: "held", op: "collection.list", limit: 1 });
    expect(await f.request({ id: "held", op: "collection.list", limit: 1 })).toEqual({
      id: "held",
      ok: false,
      status: 429,
      error: {
        code: "duplicate_id",
        message:
          "Duplicate request id: at most 1 in-flight request per id (1 already active). Wait for it to finish or use a new id.",
      },
    });
    for (const id of ["b", "c", "d"]) f.port.postMessage({ id, op: "collection.list", limit: 1 });
    expect(await f.request({ id: "overflow", op: "collection.list", limit: 1 })).toEqual({
      id: "overflow",
      ok: false,
      status: 429,
      error: {
        code: "rate_limited",
        message:
          "Rate limit reached: at most 4 concurrent requests allowed (4 currently in flight). Wait for an active request to finish, then try again.",
      },
    });
  } finally {
    f.close();
    release();
  }
});
it.each(["frame", "session"])(
  "closes the channel and cancels pending responses on stale %s",
  async (kind) => {
    let admitted!: () => void, release!: () => void, signal!: AbortSignal;
    const ready = new Promise<void>((resolve) => {
        admitted = resolve;
      }),
      hold = new Promise<void>((resolve) => {
        release = resolve;
      });
    const f = harness(async (_body, current) => {
      signal = current;
      admitted();
      await hold;
      return Response.json({ private: "must not arrive" });
    });
    try {
      f.port.postMessage({ id: "pending", op: "collection.list", limit: 1 });
      await ready;
      const closed = once(f.port, "close");
      if (kind === "frame") f.frame.dispatchEvent(new Event("load"));
      else f.lifetime.abort();
      expect(signal.aborted).toBe(true);
      await closed;
      release();
    } finally {
      f.close();
      release();
    }
  },
);
it("passes authority refusal and conflict while hiding arbitrary upstream errors", async () => {
  const statuses = [404, 409, 500];
  const f = harness(async () => new Response(null, { status: statuses.shift()! }));
  try {
    for (const [id, status] of [
      ["revoked", 404],
      ["conflict", 409],
      ["offline", 503],
    ] as const)
      expect(await f.request({ id, op: "collection.list", limit: 1 })).toEqual({
        id,
        ok: false,
        status,
      });
  } finally {
    f.close();
  }
});
it("bounds reply bytes and cancels unread error bodies", async () => {
  let cancelled = false;
  const responses = [
    new Response("x".repeat(1024 * 1024 + 1)),
    new Response(
      new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }),
      { status: 404 },
    ),
  ];
  const f = harness(async () => responses.shift()!);
  try {
    expect(await f.request({ id: "large", op: "collection.list", limit: 1 })).toEqual({
      id: "large",
      ok: false,
      status: 503,
    });
    expect(await f.request({ id: "error", op: "collection.list", limit: 1 })).toEqual({
      id: "error",
      ok: false,
      status: 404,
    });
    expect(cancelled).toBe(true);
  } finally {
    f.close();
  }
});

it("returns safe app refusal text and hides invalid backend errors", async () => {
  const values = [
    { code: "full", message: "This session is full." },
    { code: "full", message: "private", stack: "secret" },
    { code: "full", message: "x".repeat(8193) },
  ];
  const f = harness(async () =>
    values.length === 0
      ? Response.json({ code: "full", message: "Untrusted" }, { status: 409 })
      : Response.json(values.shift(), { headers: { "x-dohc-app-refusal": "1" } }),
  );
  try {
    const request = {
      op: "backend.invoke",
      operation: "register",
      idempotencyKey: "attempt-1",
      input: {},
    };
    expect(await f.request({ ...request, id: "safe" })).toEqual({
      id: "safe",
      ok: false,
      status: 409,
      error: { code: "full", message: "This session is full." },
    });
    for (const id of ["private", "large"])
      expect(await f.request({ ...request, id })).toEqual({ id, ok: false, status: 503 });
    expect(await f.request({ ...request, id: "bare" })).toEqual({
      id: "bare",
      ok: false,
      status: 409,
    });
  } finally {
    f.close();
  }
});

it("observes handshake, pre-forward rejections, and post-validation outcomes without breaking delivery", async () => {
  vi.stubGlobal("MessageChannel", NodeMessageChannel);
  const frame = new EventTarget();
  let port!: NodeMessagePort;
  Object.assign(frame, {
    contentWindow: {
      postMessage(_message: unknown, _target: string, ports: NodeMessagePort[]) {
        port = ports[0]!;
      },
    },
  });
  const events: unknown[] = [];
  const replies = [
    () => Response.json({ result: { ok: 1 }, revision: 1, replayed: false }),
    () =>
      Response.json(
        { code: "workshop_full", message: "Full" },
        { headers: { "x-dohc-app-refusal": "1" } },
      ),
    () =>
      Response.json(
        { code: "bad", message: "bad", extra: true },
        { headers: { "x-dohc-app-refusal": "1" } },
      ),
  ];
  const lifetime = new AbortController();
  attachAppCollectionBroker(
    frame as HTMLIFrameElement,
    async () => replies.shift()!(),
    lifetime.signal,
    (event) => {
      events.push(event);
      if (event.kind === "handshake-delivered") throw new Error("observer failure ignored");
    },
  );
  try {
    frame.dispatchEvent(new Event("load"));
    const send = (body: unknown) => {
      const reply = once(port, "message");
      port.postMessage(body);
      return reply.then(([value]) => value);
    };
    port.postMessage({ id: "", op: "backend.invoke", operation: "bookSeat" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await send({ id: "bad-keys", op: "backend.invoke", operation: "bookSeat" })).toEqual({
      id: "bad-keys",
      ok: false,
      status: 400,
    });
    expect(
      await send({
        id: "ok-1",
        op: "backend.invoke",
        operation: "bookSeat",
        idempotencyKey: "k1",
        input: {},
      }),
    ).toMatchObject({ id: "ok-1", ok: true });
    expect(
      await send({
        id: "refused-1",
        op: "backend.invoke",
        operation: "bookSeat",
        idempotencyKey: "k2",
        input: {},
      }),
    ).toMatchObject({ id: "refused-1", ok: false, status: 409 });
    expect(
      await send({
        id: "bad-409",
        op: "backend.invoke",
        operation: "bookSeat",
        idempotencyKey: "k3",
        input: {},
      }),
    ).toEqual({ id: "bad-409", ok: false, status: 503 });
    expect(events).toEqual([
      { kind: "handshake-delivered" },
      {
        kind: "rejected",
        reason: "invalid_id",
        status: null,
        op: "backend.invoke",
        operation: "bookSeat",
      },
      {
        kind: "rejected",
        reason: "invalid_keys",
        status: 400,
        op: "backend.invoke",
        operation: "bookSeat",
      },
      { kind: "started", id: "ok-1", op: "backend.invoke", operation: "bookSeat" },
      {
        kind: "completed",
        id: "ok-1",
        op: "backend.invoke",
        operation: "bookSeat",
        status: 200,
        ok: true,
      },
      { kind: "started", id: "refused-1", op: "backend.invoke", operation: "bookSeat" },
      {
        kind: "completed",
        id: "refused-1",
        op: "backend.invoke",
        operation: "bookSeat",
        status: 409,
        ok: false,
        refusalCode: "workshop_full",
      },
      { kind: "started", id: "bad-409", op: "backend.invoke", operation: "bookSeat" },
      {
        kind: "completed",
        id: "bad-409",
        op: "backend.invoke",
        operation: "bookSeat",
        status: 503,
        ok: false,
      },
    ]);
  } finally {
    lifetime.abort();
    vi.unstubAllGlobals();
  }
});

it("forwards one-way dataset.changed push events, accepts readOnly: true, and supports local session limits", async () => {
  vi.stubGlobal("MessageChannel", NodeMessageChannel);
  const frame = new EventTarget();
  let port!: NodeMessagePort;
  let handshake: unknown;
  Object.assign(frame, {
    contentWindow: {
      postMessage(message: unknown, _target: string, ports: NodeMessagePort[]) {
        handshake = message;
        port = ports[0]!;
      },
    },
  });
  const received: unknown[] = [];
  const lifetime = new AbortController();
  const broker = attachAppCollectionBroker(
    frame as HTMLIFrameElement,
    async (body) => {
      received.push(body);
      return Response.json({ result: { ok: true }, revision: 1, replayed: false });
    },
    lifetime.signal,
    undefined,
    { maxPending: 12, backendBurst: 120, backendRefillMs: 50 },
  );
  try {
    broker.notifyDatasetChanged("expenses", 2);
    broker.notifyDatasetChanged("BadAlias", 9);
    broker.notifyDatasetChanged("expenses", -1);
    frame.dispatchEvent(new Event("load"));
    expect(handshake).toEqual({
      kind: "dohc-app-channel",
      version: 1,
      maxInFlight: 8,
      budget: {
        maxInFlight: 12,
        calls: { burst: 120, refillMs: 50 },
        files: { burst: 120, refillMs: 250 },
      },
    });

    const liveEvent = once(port, "message");
    broker.notifyDatasetChanged("BadAlias", 9);
    broker.notifyDatasetChanged("expenses", -1);
    broker.notifyDatasetChanged("workouts", 3);
    expect((await liveEvent)[0]).toEqual({
      kind: "dataset.changed",
      dataset: "workouts",
      revision: 3,
    });

    const send = (body: unknown) => {
      const reply = once(port, "message");
      port.postMessage(body);
      return reply.then(([value]) => value);
    };
    expect(
      await send({
        id: "ro-ok",
        op: "backend.invoke",
        operation: "listExpenses",
        idempotencyKey: "read-1",
        input: {},
        dataset: "expenses",
        readOnly: true,
      }),
    ).toMatchObject({ id: "ro-ok", ok: true });
    expect(
      await send({
        id: "ro-false",
        op: "backend.invoke",
        operation: "listExpenses",
        idempotencyKey: "read-2",
        input: {},
        readOnly: false,
      }),
    ).toEqual({ id: "ro-false", ok: false, status: 400 });
    expect(received).toHaveLength(1);
    expect((received[0] as Record<string, unknown>).readOnly).toBe(true);
  } finally {
    lifetime.abort();
    vi.unstubAllGlobals();
  }
});

it("surfaces explicit rate-limit details on token exhaustion and upstream Retry-After", async () => {
  const f = harness(async () =>
    Response.json(
      {
        code: "rate_limited",
        message: "secret internal stack",
        retryAfterMs: 7000,
      },
      { status: 429, headers: { "retry-after": "7" } },
    ),
  );
  try {
    const upstream = await f.request({
      id: "up-429",
      op: "backend.invoke",
      operation: "list",
      idempotencyKey: "k-up",
      input: {},
    });
    expect(upstream).toEqual({
      id: "up-429",
      ok: false,
      status: 429,
      error: {
        code: "rate_limited",
        message: "Rate limit reached by app host (HTTP 429). Try again in 7 s.",
        retryAfterMs: 7000,
      },
    });
    expect(JSON.stringify(upstream)).not.toContain("secret");
  } finally {
    f.close();
  }

  vi.stubGlobal("MessageChannel", NodeMessageChannel);
  const trustedFrame = new EventTarget();
  let trustedPort!: NodeMessagePort;
  Object.assign(trustedFrame, {
    contentWindow: {
      postMessage(_message: unknown, _target: string, ports: NodeMessagePort[]) {
        trustedPort = ports[0]!;
      },
    },
  });
  const trustedLifetime = new AbortController();
  attachAppCollectionBroker(
    trustedFrame as HTMLIFrameElement,
    async () =>
      Response.json(
        {
          code: "rate_limited",
          message:
            "Rate limit reached: 120 of 120 requests used in the 6 s burst window. Try again in 50 ms.",
          retryAfterMs: 50,
        },
        { status: 429, headers: { "retry-after": "1" } },
      ),
    trustedLifetime.signal,
    undefined,
    { maxPending: 12, backendBurst: 120, backendRefillMs: 50, trustRateLimitDetails: true },
  );
  try {
    trustedFrame.dispatchEvent(new Event("load"));
    const reply = once(trustedPort, "message");
    trustedPort.postMessage({
      id: "trusted-429",
      op: "backend.invoke",
      operation: "list",
      idempotencyKey: "k-trusted",
      input: {},
    });
    expect((await reply)[0]).toEqual({
      id: "trusted-429",
      ok: false,
      status: 429,
      error: {
        code: "rate_limited",
        message:
          "Rate limit reached: 120 of 120 requests used in the 6 s burst window. Try again in 50 ms.",
        retryAfterMs: 50,
      },
    });
  } finally {
    trustedLifetime.abort();
    vi.unstubAllGlobals();
  }

  let now = 1_000_000;
  const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
  const f2 = harness();
  try {
    for (let i = 0; i < 30; i++) {
      expect(
        (
          await f2.request({
            id: `b-${i}`,
            op: "backend.invoke",
            operation: "list",
            idempotencyKey: `k-${i}`,
            input: {},
          })
        ).ok,
      ).toBe(true);
    }
    const limited = await f2.request({
      id: "b-over",
      op: "backend.invoke",
      operation: "list",
      idempotencyKey: "k-over",
      input: {},
    });
    expect(limited).toMatchObject({
      id: "b-over",
      ok: false,
      status: 429,
      error: {
        code: "rate_limited",
        retryAfterMs: 2000,
      },
    });
    expect(limited.error.message).toContain("30 of 30 backend requests");
    expect(limited.error.message).toContain("60 s burst window");
    expect(limited.error.message).toContain("Try again in 2 s");
    now += 2000;
    expect(
      (
        await f2.request({
          id: "b-after",
          op: "backend.invoke",
          operation: "list",
          idempotencyKey: "k-after",
          input: {},
        })
      ).ok,
    ).toBe(true);
  } finally {
    nowSpy.mockRestore();
    f2.close();
  }
});

it("gates host.copy and host.print on user activation, size bounds, and anti-spam cooldowns without consuming backend slots", async () => {
  vi.stubGlobal("MessageChannel", NodeMessageChannel);
  let isActive = false;
  vi.stubGlobal("navigator", {
    userActivation: {
      get isActive() {
        return isActive;
      },
    },
  });
  let now = 2_000_000;
  const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
  const frame = new EventTarget();
  let port!: NodeMessagePort;
  Object.assign(frame, {
    contentWindow: {
      postMessage(_message: unknown, _target: string, ports: NodeMessagePort[]) {
        port = ports[0]!;
      },
    },
  });
  const copied: string[] = [];
  const printed: Array<{ height?: number }> = [];
  let releasePrint!: () => void;
  let releaseBackend!: () => void;
  const backendGate = new Promise<void>((resolve) => {
    releaseBackend = resolve;
  });
  const lifetime = new AbortController();
  const events: unknown[] = [];
  attachAppCollectionBroker(
    frame as HTMLIFrameElement,
    async () => {
      await backendGate;
      return Response.json({ result: null, revision: 1, replayed: false });
    },
    lifetime.signal,
    (event) => events.push(event),
    undefined,
    {
      copyText: async (text) => {
        copied.push(text);
      },
      print: async (options) => {
        printed.push(options);
        await new Promise<void>((resolve) => {
          releasePrint = resolve;
        });
      },
    },
  );
  try {
    frame.dispatchEvent(new Event("load"));
    const send = (body: unknown) => {
      const reply = once(port, "message");
      port.postMessage(body);
      return reply.then(([value]) => value);
    };

    expect(await send({ id: "c-no-act", op: "host.copy", text: "secret" })).toEqual({
      id: "c-no-act",
      ok: false,
      status: 409,
      error: {
        code: "user_activation_required",
        message: "Clipboard copy requires a recent click or key press.",
      },
    });
    expect(await send({ id: "p-no-act", op: "host.print" })).toEqual({
      id: "p-no-act",
      ok: false,
      status: 409,
      error: {
        code: "user_activation_required",
        message: "Printing requires a recent click or key press.",
      },
    });
    expect(copied).toEqual([]);
    expect(printed).toEqual([]);

    isActive = true;
    expect(await send({ id: "c-bad-key", op: "host.copy", text: "ok", extra: 1 })).toEqual({
      id: "c-bad-key",
      ok: false,
      status: 400,
    });
    const oversize = await send({ id: "c-big", op: "host.copy", text: "a".repeat(65_537) });
    expect(oversize).toEqual({
      id: "c-big",
      ok: false,
      status: 413,
      error: {
        code: "payload_too_large",
        message: "Clipboard text exceeded its limit of 65536 bytes (used 65537 bytes).",
      },
    });
    const escapedText = "\u001e".repeat(33_000);
    expect(await send({ id: "c-escaped", op: "host.copy", text: escapedText })).toEqual({
      id: "c-escaped",
      ok: true,
      value: { copied: true },
    });
    expect(copied.pop()).toBe(escapedText);
    now += 1000;

    for (let i = 0; i < 4; i++) {
      port.postMessage({
        id: `hold-${i}`,
        op: "backend.invoke",
        operation: "slow",
        idempotencyKey: `s-${i}`,
        input: {},
      });
    }
    expect(await send({ id: "c-ok", op: "host.copy", text: "JOIN-1234" })).toEqual({
      id: "c-ok",
      ok: true,
      value: { copied: true },
    });
    expect(copied).toEqual(["JOIN-1234"]);

    const copySpam = await send({ id: "c-spam", op: "host.copy", text: "SECOND" });
    expect(copySpam).toMatchObject({
      id: "c-spam",
      ok: false,
      status: 429,
      error: { code: "rate_limited", retryAfterMs: 1000 },
    });
    now += 1000;
    expect(await send({ id: "c-ok-2", op: "host.copy", text: "KEY-5678" })).toEqual({
      id: "c-ok-2",
      ok: true,
      value: { copied: true },
    });

    expect(await send({ id: "p-bad-h", op: "host.print", height: 0 })).toEqual({
      id: "p-bad-h",
      ok: false,
      status: 400,
    });
    expect(await send({ id: "p-ok", op: "host.print", height: 2400 })).toEqual({
      id: "p-ok",
      ok: true,
      value: { printed: true },
    });
    expect(printed).toEqual([{ height: 2400 }]);

    const printWhileOpen = await send({ id: "p-nested", op: "host.print" });
    expect(printWhileOpen).toMatchObject({
      id: "p-nested",
      ok: false,
      status: 429,
      error: { code: "rate_limited" },
    });
    expect(printWhileOpen.error.message).toContain("at most 1 print dialog at a time");

    releasePrint();
    await Promise.resolve();
    now += 1000;
    const printSameClick = await send({ id: "p-cooldown", op: "host.print" });
    expect(printSameClick).toMatchObject({
      id: "p-cooldown",
      ok: false,
      status: 429,
      error: { code: "rate_limited", retryAfterMs: 4500 },
    });
    expect(printSameClick.error.message).toContain("5.5 s");

    now += 4500;
    expect(await send({ id: "p-ok-2", op: "host.print" })).toEqual({
      id: "p-ok-2",
      ok: true,
      value: { printed: true },
    });
    releasePrint();
    expect(events).toContainEqual({
      kind: "completed",
      id: "c-no-act",
      op: "host.copy",
      status: 409,
      ok: false,
      refusalCode: "user_activation_required",
    });
    expect(events).toContainEqual({
      kind: "completed",
      id: "c-ok",
      op: "host.copy",
      status: 200,
      ok: true,
    });
    expect(events).toContainEqual({
      kind: "completed",
      id: "p-ok",
      op: "host.print",
      status: 200,
      ok: true,
    });
  } finally {
    releaseBackend();
    nowSpy.mockRestore();
    lifetime.abort();
    vi.unstubAllGlobals();
  }
});

it("raises request and reply caps only for invokes and only when the host grants them", async () => {
  const large = "x".repeat(200 * 1024),
    huge = "x".repeat(2 * 1024 * 1024);
  const invoke = { op: "backend.invoke", operation: "importRows", idempotencyKey: "k", input: {} };
  const reply = async (body: unknown) =>
    Response.json((body as { input?: { huge?: true } }).input?.huge ? { result: huge } : body);
  const standard = harness(reply);
  try {
    expect(await standard.request({ ...invoke, id: "big", input: { large } })).toEqual({
      id: "big",
      ok: false,
      status: 413,
    });
    expect(await standard.request({ ...invoke, id: "reply", input: { huge: true } })).toEqual({
      id: "reply",
      ok: false,
      status: 503,
    });
  } finally {
    standard.close();
  }
  const bulk = harness(reply, { invokeRequestBytes: 2_097_152, invokeResultBytes: 4_198_400 });
  try {
    expect((await bulk.request({ ...invoke, id: "big", input: { large } })).ok).toBe(true);
    expect((await bulk.request({ ...invoke, id: "reply", input: { huge: true } })).ok).toBe(true);
    expect(
      await bulk.request({
        id: "attempt",
        op: "backend.attempt",
        operation: "importRows",
        request: { large },
      }),
    ).toEqual({ id: "attempt", ok: false, status: 413 });
  } finally {
    bulk.close();
  }
});

it("hands the host one notice at a time and only single lines within their limits", async () => {
  vi.stubGlobal("MessageChannel", NodeMessageChannel);
  const frame = new EventTarget();
  let port!: NodeMessagePort;
  Object.assign(frame, {
    contentWindow: {
      postMessage(_message: unknown, _target: string, ports: NodeMessagePort[]) {
        port = ports[0]!;
      },
    },
  });
  const notices: unknown[] = [];
  let release!: (recorded: boolean) => void;
  const lifetime = new AbortController();
  attachAppCollectionBroker(
    frame as HTMLIFrameElement,
    async () => Response.json({}),
    lifetime.signal,
    undefined,
    undefined,
    {
      notice: (notice) => {
        notices.push(notice);
        return new Promise<boolean>((resolve) => {
          release = resolve;
        });
      },
    },
  );
  try {
    frame.dispatchEvent(new Event("load"));
    const send = (body: unknown) => {
      const reply = once(port, "message");
      port.postMessage(body);
      return reply.then(([value]) => value);
    };
    const invalid: Array<[string, Record<string, unknown>]> = [
      ["n-newline", { message: "Import failed\nat row 3" }],
      ["n-separator", { message: `Import failed${String.fromCharCode(0x2028)}at row 3` }],
      ["n-long", { message: "x".repeat(201) }],
      ["n-blank", { message: "   " }],
      ["n-detail", { message: "Import failed", detail: "y".repeat(501) }],
      ["n-extra", { message: "Import failed", retry: true }],
      ["n-type", { message: 7 }],
    ];
    for (const [id, body] of invalid)
      expect(await send({ id, op: "host.notice", ...body })).toEqual({
        id,
        ok: false,
        status: 400,
      });
    expect(notices).toEqual([]);

    port.postMessage({
      id: "n-1",
      op: "host.notice",
      message: "Bank import stopped at row 40",
      detail: "Row 40 has no date.",
    });
    await vi.waitFor(() => expect(notices).toHaveLength(1));
    for (const id of ["n-2", "n-3"])
      expect(await send({ id, op: "host.notice", message: "Again" })).toEqual({
        id,
        ok: true,
        value: { recorded: false },
      });
    const first = once(port, "message");
    release(true);
    expect((await first)[0]).toEqual({ id: "n-1", ok: true, value: { recorded: true } });
    const later = send({ id: "n-4", op: "host.notice", message: "Later" });
    await vi.waitFor(() => expect(notices).toHaveLength(2));
    release(false);
    expect(await later).toEqual({ id: "n-4", ok: true, value: { recorded: false } });
    expect(notices).toEqual([
      { message: "Bank import stopped at row 40", detail: "Row 40 has no date." },
      { message: "Later" },
    ]);
  } finally {
    lifetime.abort();
    vi.unstubAllGlobals();
  }
});

it("answers a notice as not recorded where the host keeps no Notices", async () => {
  const shared = harness();
  try {
    expect(await shared.request({ id: "n", op: "host.notice", message: "Payment failed" })).toEqual(
      { id: "n", ok: true, value: { recorded: false } },
    );
  } finally {
    shared.close();
  }
});

it("answers the work summary off without a host action, and opens access only after a click", async () => {
  let active = false;
  const activation = () =>
    vi.stubGlobal("navigator", {
      userActivation: {
        get isActive() {
          return active;
        },
      },
    });
  activation();
  const bare = harness();
  try {
    expect(await bare.request({ id: "s", op: "host.workSummary", after: 0 })).toEqual({
      id: "s",
      ok: true,
      value: { on: false },
    });
    expect(await bare.request({ id: "x", op: "host.workSummary", after: -1 })).toMatchObject({
      status: 400,
    });
  } finally {
    bare.close();
  }
  const summary = {
    on: true as const,
    arrivals: [{ id: 4, kind: "app" as const, by: "person" as const, first: false }],
  };
  const workSummary = vi.fn(async () => summary);
  const openAccess = vi.fn(async () => true);
  activation();
  const f = harness(undefined, undefined, { workSummary, openAccess });
  try {
    expect(await f.request({ id: "s", op: "host.workSummary", after: 3 })).toEqual({
      id: "s",
      ok: true,
      value: summary,
    });
    expect(workSummary).toHaveBeenCalledExactlyOnceWith(3);
    expect(await f.request({ id: "a", op: "host.openAccess" })).toMatchObject({ value: false });
    expect(openAccess).not.toHaveBeenCalled();
    active = true;
    expect(await f.request({ id: "b", op: "host.openAccess" })).toMatchObject({ value: true });
    expect(openAccess).toHaveBeenCalledExactlyOnceWith({ activated: true });
  } finally {
    f.close();
  }
});

it("asks the agent only with the host's action, after a click, and one message at a time", async () => {
  let active = false;
  const activation = () =>
    vi.stubGlobal("navigator", {
      userActivation: {
        get isActive() {
          return active;
        },
      },
    });
  activation();
  const bare = harness();
  try {
    active = true;
    // The host offers askAgent only to an app approved with "agent": true.
    expect(await bare.request({ id: "u", op: "host.askAgent", text: "hi" })).toEqual({
      id: "u",
      ok: true,
      value: "unavailable",
    });
  } finally {
    bare.close();
  }
  let finish!: (value: "sent") => void;
  const askAgent = vi.fn(
    (input: { text?: string }) =>
      new Promise<"ready" | "sent">((resolve) =>
        input.text === undefined
          ? resolve("ready")
          : input.text === "Tock is stuck."
            ? (finish = resolve)
            : resolve("sent"),
      ),
  );
  const openFile = vi.fn(async () => true);
  activation();
  const f = harness(undefined, undefined, { askAgent, openFile });
  try {
    active = false;
    expect(await f.request({ id: "a", op: "host.askAgent" })).toMatchObject({
      value: "unavailable",
    });
    expect(askAgent).not.toHaveBeenCalled();
    active = true;
    expect(await f.request({ id: "b", op: "host.askAgent" })).toMatchObject({ value: "ready" });
    expect(askAgent).toHaveBeenLastCalledWith({}, { activated: true });
    const replies = new Map<string, unknown>();
    const collect = (reply: { id: string }) => replies.set(reply.id, reply);
    f.port.on("message", collect);
    f.port.postMessage({ id: "c", op: "host.askAgent", text: "Tock is stuck." });
    await vi.waitFor(() => expect(askAgent).toHaveBeenCalledTimes(2));
    f.port.postMessage({ id: "d", op: "host.askAgent", text: "again" });
    await vi.waitFor(() => expect(replies.get("d")).toMatchObject({ value: "busy" }));
    finish("sent");
    await vi.waitFor(() => expect(replies.get("c")).toMatchObject({ value: "sent" }));
    f.port.off("message", collect);
    expect(askAgent).toHaveBeenCalledTimes(2);
    expect(await f.request({ id: "e", op: "host.askAgent", text: "x".repeat(2001) })).toMatchObject(
      {
        ok: false,
        status: 413,
        error: {
          message: "An agent message exceeded its limit of 2000 characters (used 2001 characters).",
        },
      },
    );
    for (const [index, text] of ["", "  ", "bell\u0007", "tab\there"].entries())
      expect(await f.request({ id: `g${index}`, op: "host.askAgent", text })).toMatchObject({
        status: 400,
      });
    expect(await f.request({ id: "h", op: "host.askAgent", text: "two\nlines" })).toMatchObject({
      value: "sent",
    });
    expect(await f.request({ id: "i", op: "host.askAgent", extra: 1 })).toMatchObject({
      status: 400,
    });
    active = false;
    expect(await f.request({ id: "j", op: "host.openFile", path: "a.md" })).toMatchObject({
      value: false,
    });
    expect(openFile).not.toHaveBeenCalled();
    active = true;
    expect(await f.request({ id: "k", op: "host.openFile", path: "a.md" })).toMatchObject({
      value: true,
    });
    expect(openFile).toHaveBeenCalledExactlyOnceWith({ path: "a.md" }, { activated: true });
  } finally {
    f.close();
  }
});
