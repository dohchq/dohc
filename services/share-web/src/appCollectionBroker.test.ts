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
  type AppBrokerObservation,
} from "@dohc/app-browser/broker";

function harness(
  send: (
    body: unknown,
    signal: AbortSignal,
    request: { activated: boolean; pageRows?: number },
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

/** A relay-like list of `total` rows of `width` characters, fifty a page unless asked for more, up to `most` or 256 KiB. */
function listHost(total: number, width: number | ((row: number) => number) = 200, most = 900) {
  const requests: Array<{ after: number | undefined; pageRows: number | undefined }> = [];
  let refusals = 0;
  return {
    requests,
    refuse: (count: number) => void (refusals = count),
    async send(body: unknown, _signal: AbortSignal, { pageRows }: { pageRows?: number }) {
      const { input, readOnly } = body as { input: { after?: number }; readOnly?: true };
      if (!readOnly) return Response.json({ result: null, revision: 1, replayed: false });
      requests.push({ after: input.after, pageRows });
      if (refusals > 0) {
        refusals--;
        return new Response(null, { status: 429 });
      }
      const start = input.after ?? 0;
      let limit = Math.min(most, Math.max(50, pageRows ?? 50)),
        rows: string[];
      do {
        rows = Array.from({ length: Math.min(limit, total - start) }, (_, index) =>
          "x".repeat(typeof width === "number" ? width : width(start + index)),
        );
        limit = Math.floor(limit / 2);
      } while (JSON.stringify(rows).length > 256 * 1024);
      const end = start + rows.length;
      return Response.json({
        result: { rows, nextCursor: end < total ? end : null },
        revision: 1,
        replayed: false,
      });
    },
  };
}
type ListReply = {
  ok: boolean;
  status?: number;
  value: { result: { nextCursor: number | null } };
};
let listCall = 0;
const readPage = (f: ReturnType<typeof harness>, input: object) =>
  f.request({
    id: `list-${++listCall}`,
    op: "backend.invoke",
    operation: "list",
    idempotencyKey: "read",
    readOnly: true,
    input,
  }) as Promise<ListReply>;
const readList = async (f: ReturnType<typeof harness>) => {
  let after: number | null = null;
  do {
    const reply: ListReply = await readPage(f, after === null ? {} : { after });
    expect(reply).toMatchObject({ ok: true });
    after = reply.value.result.nextCursor;
  } while (after !== null);
};

it("asks for long pages while an app reads a whole list, as long as its rows allow", async () => {
  for (const { width, least } of [
    { width: 100, least: 900 },
    { width: 1000, least: 200 },
  ]) {
    const host = listHost(1000, width);
    const f = harness(host.send);
    try {
      await readList(f);
      expect(host.requests.slice(0, 3)).toMatchObject([
        { after: undefined, pageRows: undefined },
        { after: 50, pageRows: undefined },
        { after: 100 },
      ]);
      const long = host.requests[2]!.pageRows!;
      expect(long).toBeGreaterThanOrEqual(least);
      expect(long).toBeLessThanOrEqual(900);
      expect(long * width).toBeLessThan(256 * 1024);
    } finally {
      f.close();
    }
  }
});

it("asks for fewer rows after a page came back short, then for more again", async () => {
  const host = listHost(1000, 100, 300);
  const f = harness(host.send);
  try {
    await readList(f);
    expect(host.requests.map(({ pageRows }) => pageRows)).toEqual([
      undefined,
      undefined,
      900,
      300,
      600,
    ]);
  } finally {
    f.close();
  }
  // A few long notes near the start, three enormous rows, and thousands of short ones.
  const mixed = listHost(10_000, (row) =>
    row >= 2000 && row < 2003 ? 200_000 : row >= 50 && row < 100 ? 4700 : 100,
  );
  const g = harness(mixed.send);
  try {
    await readList(g);
    expect(mixed.requests.at(-1)!.pageRows).toBe(900);
    expect(mixed.requests.length).toBeLessThan(25);
  } finally {
    g.close();
  }
});

it("keeps an app's own page size unless it reads the whole list", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const host = listHost(1000);
  const f = harness(host.send);
  const later = () => vi.setSystemTime(Date.now() + 1000);
  try {
    // One page ahead of the person, again after each refresh, and from two places at once.
    for (let refresh = 0; refresh < 3; refresh++) {
      await readPage(f, {});
      await readPage(f, { after: 50 });
      await readPage(f, { after: 50 });
      later();
    }
    // A person who turns the pages.
    for (const after of [100, 150, 200]) {
      await readPage(f, { after });
      later();
    }
    // An app that chose shorter pages.
    for (const after of [undefined, 50, 100, 150])
      await readPage(f, { limit: 10, ...(after === undefined ? {} : { after }) });
    expect(host.requests.filter(({ pageRows }) => pageRows !== undefined)).toEqual([]);
  } finally {
    f.close();
    vi.useRealTimers();
  }
});

it("waits out a limit for a read, and answers a save's refusal at once", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const host = listHost(10);
  const f = harness(host.send);
  const read = (id: string) => ({
    id,
    op: "backend.invoke",
    operation: "list",
    idempotencyKey: "read",
    readOnly: true,
    input: { filter: id },
  });
  const save = (id: string) => {
    const { readOnly: _readOnly, ...body } = read(id);
    return body;
  };
  const answers: Array<{ id: string; ok: boolean; status?: number }> = [];
  f.port.on("message", (value) => answers.push(value));
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const until = async (count: number) => {
    for (let turn = 0; turn < 200 && answers.length < count; turn++) await settle();
    expect(answers).toHaveLength(count);
  };
  try {
    // The host's own limit.
    host.refuse(2);
    f.port.postMessage(read("host"));
    for (let turn = 0; turn < 20; turn++) await settle();
    expect(answers).toEqual([]);
    for (let step = 0; step < 60 && !answers.length; step++) {
      await vi.advanceTimersByTimeAsync(100);
      await settle();
    }
    expect(answers).toMatchObject([{ id: "host", ok: true }]);
    expect(host.requests).toHaveLength(3);
    // Four at once: two wait, and leave room for a save.
    answers.length = 0;
    host.refuse(4);
    for (const id of ["one", "two", "three", "four"]) f.port.postMessage(read(id));
    await until(2);
    expect(answers).toMatchObject([{ status: 429 }, { status: 429 }]);
    f.port.postMessage(save("room"));
    await until(3);
    expect(answers[2]).toMatchObject({ id: "room", ok: true });
    for (let step = 0; step < 60 && answers.length < 5; step++) {
      await vi.advanceTimersByTimeAsync(100);
      await settle();
    }
    expect(answers.slice(3)).toMatchObject([{ ok: true }, { ok: true }]);
    // This page's own limit: every call is spent, so reads wait their turn, two at most.
    answers.length = 0;
    for (let call = 0; call < 31; call++) {
      f.port.postMessage(save(`burst-${call}`));
      await until(call + 1);
      if (!answers[call]!.ok) break;
    }
    expect(answers.at(-1)).toMatchObject({ ok: false, status: 429 });
    answers.length = 0;
    for (const id of ["wait-1", "wait-2", "wait-3"]) f.port.postMessage(read(id));
    f.port.postMessage(save("save"));
    for (let turn = 0; turn < 20; turn++) await settle();
    expect(answers.map(({ id, status }) => [id, status])).toEqual([
      ["wait-3", 429],
      ["save", 429],
    ]);
    const pass = async (ms: number) => {
      for (let at = 0; at < ms; at += 100) {
        await vi.advanceTimersByTimeAsync(100);
        await settle();
      }
    };
    // The first call back goes to a save, though two reads wait for it.
    await pass(2100);
    f.port.postMessage(save("first"));
    await until(3);
    expect(answers[2]).toMatchObject({ id: "first", ok: true });
    await pass(7000);
    expect(answers.filter(({ ok }) => ok).map(({ id }) => id)).toEqual([
      "first",
      "wait-1",
      "wait-2",
    ]);
  } finally {
    f.close();
    vi.useRealTimers();
  }
});
