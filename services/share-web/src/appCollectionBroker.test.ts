import { it, expect, vi } from "vitest";
import {
  MessageChannel as NodeMessageChannel,
  type MessagePort as NodeMessagePort,
} from "node:worker_threads";
import { once } from "node:events";
import {
  appBrokerSource,
  attachAppCollectionBroker,
  type AppBrokerHostActions,
  type AppBrokerLimits,
  type AppBrokerObservation,
} from "@dohc/app-browser/broker";

function harness(
  send: (
    body: unknown,
    signal: AbortSignal,
    request: { activated: boolean },
  ) => Promise<Response> = async (body) => Response.json(body),
  limits?: AppBrokerLimits,
  hostActions?: AppBrokerHostActions,
  {
    attach = attachAppCollectionBroker,
    observe,
  }: {
    attach?: typeof attachAppCollectionBroker;
    observe?: (event: AppBrokerObservation) => void;
  } = {},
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
  attach(frame as HTMLIFrameElement, send, lifetime.signal, observe, limits, hostActions);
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
      { activated: true, signal: expect.any(AbortSignal) },
    );
    expect(await f.request(body)).toMatchObject({ status: 429, error: { code: "duplicate_id" } });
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
    // An upload names its length ahead of its bytes.
    expect(calls).toEqual([invoke, { ...upload, byteLength: 4 }, attempt]);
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

it("reports a host action still running when the app closes as aborted, and answers nothing", async () => {
  const events: AppBrokerObservation[] = [];
  const replies: unknown[] = [];
  let noticed!: () => void;
  const handed = new Promise<void>((resolve) => (noticed = resolve));
  const f = harness(
    undefined,
    undefined,
    {
      // Like a host's fetch, the call stops when the broker closes.
      notice: (_notice, { signal }) => {
        noticed();
        return new Promise((_resolve, reject) => signal.addEventListener("abort", reject));
      },
    },
    { observe: (event) => events.push(event) },
  );
  f.port.on("message", (reply) => replies.push(reply));
  f.port.postMessage({ id: "n", op: "host.notice", message: "Payment failed" });
  await handed;
  f.close();
  await vi.waitFor(() =>
    expect(events).toContainEqual({ kind: "aborted", id: "n", op: "host.notice" }),
  );
  expect(replies).toEqual([]);
});

it("asks the agent only with the host's action, after a click, and one message at a time per 10 s", async () => {
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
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
    expect(askAgent).toHaveBeenLastCalledWith(
      {},
      { activated: true, signal: expect.any(AbortSignal) },
    );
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
    now += 9_999;
    expect(await f.request({ id: "h", op: "host.askAgent", text: "two\nlines" })).toMatchObject({
      value: "busy",
    });
    expect(await f.request({ id: "h2", op: "host.askAgent" })).toMatchObject({ value: "ready" });
    now += 1;
    expect(await f.request({ id: "h3", op: "host.askAgent", text: "two\nlines" })).toMatchObject({
      value: "sent",
    });
    for (const extra of [{ extra: 1 }, { "": 1 }])
      expect(await f.request({ id: "i", op: "host.askAgent", ...extra })).toMatchObject({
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
    expect(openFile).toHaveBeenCalledExactlyOnceWith(
      { path: "a.md" },
      { activated: true, signal: expect.any(AbortSignal) },
    );
  } finally {
    f.close();
    clock.mockRestore();
  }
});

it("runs a host action through the broker's source text, as a bootstrap page injects it", async () => {
  vi.stubGlobal("navigator", { userActivation: { isActive: false } });
  const attach = new Function(`return ${appBrokerSource}`)() as typeof attachAppCollectionBroker;
  const notice = vi.fn(async () => ({ recorded: true }));
  const f = harness(undefined, undefined, { notice }, { attach });
  try {
    expect(await f.request({ id: "n", op: "host.notice", message: "Saved" })).toEqual({
      id: "n",
      ok: true,
      value: { recorded: true },
    });
    expect(await f.request({ id: "x", op: "host.notice", message: "a\nb" })).toEqual({
      id: "x",
      ok: false,
      status: 400,
    });
    expect(notice).toHaveBeenCalledExactlyOnceWith(
      { message: "Saved" },
      { activated: false, signal: expect.any(AbortSignal) },
    );
  } finally {
    f.close();
  }
});

it("passes an upload over 20 MiB and refuses one over 100 MiB through the broker's source text", async () => {
  const attach = new Function(`return ${appBrokerSource}`)() as typeof attachAppCollectionBroker;
  const sent: number[] = [];
  const f = harness(
    async (body) => {
      sent.push((body as { byteLength: number }).byteLength);
      return Response.json({ file: null, replayed: false });
    },
    undefined,
    undefined,
    { attach },
  );
  const upload = (id: string, byteLength: number) =>
    f.request({
      id,
      op: "backend.upload",
      idempotencyKey: id,
      name: "scan.pdf",
      contentType: "application/pdf",
      bytes: new ArrayBuffer(byteLength),
    });
  try {
    expect(await upload("large", 20 * 1024 * 1024 + 1)).toMatchObject({ ok: true });
    expect(await upload("over", 100 * 1024 * 1024 + 1)).toEqual({
      id: "over",
      ok: false,
      status: 413,
    });
    expect(sent).toEqual([20 * 1024 * 1024 + 1]);
  } finally {
    f.close();
  }
});

it("tells an app who signed in on a share link, and signs in or out only on a press", async () => {
  let active = false;
  const activation = () =>
    vi.stubGlobal("navigator", {
      userActivation: {
        get isActive() {
          return active;
        },
      },
    });
  const attach = new Function(`return ${appBrokerSource}`)() as typeof attachAppCollectionBroker;
  activation();
  const bare = harness(undefined, undefined, undefined, { attach });
  try {
    // Hosts without app sign-in answer null: owners and members run as their own account.
    expect(await bare.request({ id: "a", op: "host.appUser" })).toEqual({
      id: "a",
      ok: true,
      value: null,
    });
    active = true;
    expect(await bare.request({ id: "b", op: "host.signIn" })).toMatchObject({ value: false });
  } finally {
    bare.close();
  }
  const signIn = vi.fn(() => true),
    signOut = vi.fn(() => true);
  const appUser = () => ({ user: { appUserId: "u1", email: "ada@example.test", extra: "x" } });
  activation();
  const f = harness(undefined, undefined, { appUser, signIn, signOut }, { attach });
  try {
    active = false;
    expect(await f.request({ id: "c", op: "host.appUser" })).toEqual({
      id: "c",
      ok: true,
      value: { user: { appUserId: "u1", email: "ada@example.test" } },
    });
    expect(await f.request({ id: "d", op: "host.signIn" })).toMatchObject({ value: false });
    expect(signIn).not.toHaveBeenCalled();
    active = true;
    expect(await f.request({ id: "e", op: "host.signOut" })).toMatchObject({ value: true });
    expect(signOut).toHaveBeenCalledOnce();
    for (const [index, body] of [
      { op: "host.appUser", extra: 1 },
      { op: "host.signIn", email: "ada@example.test" },
    ].entries())
      expect(await f.request({ id: `x${index}`, ...body })).toMatchObject({ status: 400 });
  } finally {
    f.close();
  }
});
