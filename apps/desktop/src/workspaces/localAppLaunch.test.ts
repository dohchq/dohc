import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { AppBackendRuntimeError } from "@dohc/app-backend-runtime";
import {
  createLocalAppLaunchHost,
  type AppLaunchActions,
  type LocalAppLaunchBackend,
  type LocalAppLaunchHost,
} from "./localAppLaunch";

const publicationId = "a".repeat(64);
const hosts: LocalAppLaunchHost[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(hosts.splice(0).map((host) => host.close()));
});
async function fixture(
  keepAlive = false,
  actions: AppLaunchActions = {},
  countWorkSummary?: () => Promise<void> | undefined,
  checkOnHandoff = false,
) {
  const lifetime = new AbortController(),
    session = new AbortController();
  let revision = 1,
    shared = false;
  const bytes = Buffer.from("document.getElementById('root').textContent='Approved app';");
  const readWorkSummary = vi.fn((after: number) =>
    after < 1 ? [{ id: 1, kind: "page" as const, by: "agent" as const, first: true }] : [],
  );
  const backend = {
    workSummary: vi.fn<NonNullable<LocalAppLaunchBackend["workSummary"]>>(() => readWorkSummary),
    openCollection: vi.fn<NonNullable<LocalAppLaunchBackend["openCollection"]>>(
      async (_id, _revision, input, _signal, show) =>
        show({
          datasetPath: "orders/dataset.json",
          datasetId: "00000000-0000-4000-8000-000000000002",
          tableId: input.table,
          history: input.history,
        }),
    ),
    checkBrowserPublication: vi.fn(
      async (_id: string, _expected: number, _signal: AbortSignal) => {},
    ),
    assertBrowserPublication: vi.fn((id: string, expected: number) => {
      if (id !== publicationId || shared || expected !== revision)
        throw Error("Unavailable publication");
    }),
    browserPublication: vi.fn((id: string) => {
      if (id !== publicationId || shared) throw Error("Unavailable publication");
      return {
        publicationId,
        authorityRevision: revision,
        appRoot: "app",
        files: [
          {
            path: "bundle.js",
            contentType: "text/javascript; charset=utf-8",
            sha256: createHash("sha256").update(bytes).digest("hex"),
            byteLength: bytes.length,
            bytes,
          },
        ],
      };
    }),
    request: vi.fn(
      async (
        _publication: string,
        _action: string,
        body: unknown,
        _signal?: AbortSignal,
        _activated?: boolean,
      ) => ({ result: body, revision: 1, replayed: false }),
    ),
    readBrowserFile: vi.fn(async (_publication: string, _body: unknown, _signal?: AbortSignal) => ({
      file: {
        fileId: "file_0123456789abcdef",
        name: "receipt.pdf",
        contentType: "application/pdf",
        byteLength: 4,
        sha256: "a".repeat(64),
      },
      bytes: Buffer.from("%PDF"),
    })),
  };
  const host = await createLocalAppLaunchHost({
    backend,
    lifetime: lifetime.signal,
    countWorkSummary,
    checkOnHandoff,
  });
  hosts.push(host);
  const launched = await host.launchSession(publicationId, session.signal, {
    keepAlive,
    ...actions,
  });
  const managed = keepAlive ? launched : undefined;
  const url = launched.url,
    origin = new URL(url).origin,
    handoff = new URL(url).hash.slice(1);
  const post = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(origin + path, {
      method: "POST",
      headers: { origin, "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const open = async () => {
    const response = await post("/session", { handoff });
    expect(response.status).toBe(200);
    return (await response.json()) as { proof: string; html: string };
  };
  return {
    host,
    backend,
    readWorkSummary,
    lifetime,
    session,
    managed,
    url,
    origin,
    handoff,
    post,
    open,
    narrow() {
      revision++;
    },
    share() {
      shared = true;
    },
  };
}
const invoke = {
  id: "one",
  op: "backend.invoke",
  operation: "register",
  idempotencyKey: "attempt-1",
  input: { count: 1 },
};

it("serves only an approved snapshot after a one-use fragment handoff", async () => {
  const f = await fixture();
  const bootstrap = await fetch(f.origin + "/bootstrap");
  expect(bootstrap.status).toBe(200);
  const html = await bootstrap.text();
  expect(html).not.toContain(f.handoff);
  expect(html).not.toContain("Approved app");
  expect(html).toContain(
    "frame.sandbox='allow-scripts allow-forms allow-downloads allow-popups allow-popups-to-escape-sandbox'",
  );
  expect(bootstrap.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(bootstrap.headers.get("content-security-policy")).toContain("frame-src 'self';");
  expect(bootstrap.headers.get("cross-origin-opener-policy")).toBe("same-origin");
  const opened = await f.open();
  expect(opened.html).toContain("Approved app");
  expect(opened.html).not.toContain(opened.proof);
  expect((await f.post("/session", { handoff: f.handoff })).status).toBe(404);
  expect((await fetch(f.origin + "/backend.js")).status).toBe(404);
});
it("serves live reload's build on open and on resume, held to the approved publication", async () => {
  const f = await fixture();
  const bytes = Buffer.from("document.getElementById('root').textContent='Saved change';");
  const live = await f.host.launchSession(publicationId, f.session.signal, {
    keepAlive: true,
    files: [
      {
        path: "bundle.js",
        contentType: "text/javascript; charset=utf-8",
        sha256: createHash("sha256").update(bytes).digest("hex"),
        byteLength: bytes.length,
        bytes,
      },
    ],
  });
  const { origin } = new URL(live.url);
  const post = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(origin + path, {
      method: "POST",
      headers: { origin, "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const opened = (await (
    await post("/session", { handoff: new URL(live.url).hash.slice(1) })
  ).json()) as { proof: string; html: string };
  expect(opened.html).toContain("Saved change");
  const resumed = await post("/resume", undefined, { "x-dohc-app-proof": opened.proof });
  expect(((await resumed.json()) as { html: string }).html).toContain("Saved change");
  f.narrow();
  expect(live.isAlive()).toBe(false);
  expect(live.ended.reason).toBe("needs-approval");
});

it("retires a temporary page when its storage recheck stalls past the deadline", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const f = await fixture(true, {}, undefined, true);
  await f.open();
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  f.backend.checkBrowserPublication.mockClear().mockReturnValueOnce(new Promise<void>(() => {}));
  await vi.advanceTimersByTimeAsync(15_000);
  expect(f.backend.checkBrowserPublication).toHaveBeenCalledOnce();
  deadline.abort(new DOMException("Timed out", "TimeoutError"));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.managed?.ended.reason).toBe("needs-approval");
  expect(f.managed?.isAlive()).toBe(false);
});

it("rechecks temporary storage before handing over the page and before a refresh", async () => {
  const first = await fixture(true, {}, undefined, true);
  first.backend.checkBrowserPublication.mockRejectedValueOnce(new Error("Home changed"));
  expect((await first.post("/session", { handoff: first.handoff })).status).toBe(404);
  expect(first.managed?.ended.reason).toBe("needs-approval");
  const next = await fixture(true, {}, undefined, true);
  const { proof } = await next.open();
  const headers = { "x-dohc-app-proof": proof };
  expect((await next.post("/resume", {}, headers)).status).toBe(200);
  next.backend.checkBrowserPublication.mockRejectedValueOnce(new Error("Home changed"));
  expect((await next.post("/resume", {}, headers)).status).toBe(404);
  expect(next.managed?.ended.reason).toBe("needs-approval");
});

it("requires exact origin, host, handoff, and proof and strips caller authority", async () => {
  const f = await fixture();
  expect((await f.post("/session", { handoff: f.handoff }, { origin: "null" })).status).toBe(404);
  expect((await f.post("/session", { handoff: "x".repeat(43) })).status).toBe(404);
  const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(
      f.origin + "/bootstrap",
      { headers: { host: "attacker.example" } },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    request.once("error", reject);
    request.end();
  });
  expect(wrongHost).toBe(404);
  const opened = await f.open(),
    headers = { "x-dohc-app-proof": opened.proof };
  expect((await f.post("/backend", invoke)).status).toBe(404);
  expect((await f.post("/backend", invoke, { ...headers, origin: "null" })).status).toBe(404);
  for (const patch of [
    { authorityRevision: 9 },
    { publicationId: "b".repeat(64) },
    { caller: { kind: "owner" } },
    { path: "private.sqlite" },
  ]) {
    expect((await f.post("/backend", { ...invoke, ...patch }, headers)).status).toBe(400);
  }
  expect(f.backend.request).not.toHaveBeenCalled();
  expect((await f.post("/backend", invoke, headers)).status).toBe(200);
  expect(f.backend.request).toHaveBeenCalledWith(
    publicationId,
    "invoke",
    {
      authorityRevision: 1,
      operation: "register",
      idempotencyKey: "attempt-1",
      input: { count: 1 },
    },
    expect.any(AbortSignal),
    false,
    // The owner runs it, not a share link's visitor.
    undefined,
  );
});

/** A `/host` body for one host action, as the bootstrap's forwarder sends it. */
const hostBody = <T extends object = object>(name: string, body = {} as T) => ({
  ...body,
  op: `host.${name}`,
});
/** The host actions a bootstrap forwards to main. */
const forwarded = (names: string[]) => `Object.fromEntries(${JSON.stringify(names)}.map(`;

it("opens a Collection only with a dohc tab action, its proof, and a recent activation", async () => {
  const body = hostBody("openCollection", {
    table: "00000000-0000-4000-8000-000000000001",
    history: true,
  });
  const show = vi.fn(() => true);
  const beginOpenCollection = vi.fn(() => show);
  for (const f of [await fixture(false, { beginOpenCollection }), await fixture(true)]) {
    const { proof } = await f.open();
    expect(await (await fetch(f.origin + "/bootstrap")).text()).toContain(forwarded([]));
    expect(
      await (
        await f.post("/host", body, {
          "x-dohc-app-proof": proof,
          "x-dohc-app-activated": "1",
        })
      ).json(),
    ).toBe(false);
    expect(f.backend.openCollection).not.toHaveBeenCalled();
  }
  const f = await fixture(true, { beginOpenCollection });
  const { proof } = await f.open();
  const headers = { "x-dohc-app-proof": proof, "x-dohc-app-activated": "1" };
  const bootstrap = await (await fetch(f.origin + "/bootstrap")).text();
  expect(bootstrap).toContain(forwarded(["openCollection"]));
  expect(bootstrap).toContain("'x-dohc-app-activated':call.activated?'1':'0'");
  expect((await f.post("/host", body, { "x-dohc-app-activated": "1" })).status).toBe(404);
  expect(await (await f.post("/host", body, { "x-dohc-app-proof": proof })).json()).toBe(false);
  expect(beginOpenCollection).not.toHaveBeenCalled();
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  expect(await (await f.post("/host", body, headers)).json()).toBe(true);
  expect(show).toHaveBeenCalledExactlyOnceWith({
    datasetPath: "orders/dataset.json",
    datasetId: "00000000-0000-4000-8000-000000000002",
    tableId: body.table,
    history: true,
  });
  now += 4_999;
  expect(await (await f.post("/host", body, headers)).json()).toBe(false);
  expect(f.backend.openCollection).toHaveBeenCalledTimes(1);
  now += 1;
  // A body the table refuses is refused before the wait starts.
  expect(
    (await f.post("/host", { ...body, datasetPath: "unrelated/dataset.json" }, headers)).status,
  ).toBe(400);
  expect(f.backend.openCollection).toHaveBeenCalledTimes(1);
  expect(await (await f.post("/host", body, headers)).json()).toBe(true);
});

it("tells a dohc tab its app stopped, with the app's one-line error, at most once per 5 s", async () => {
  const body = hostBody("crashed", { message: "TypeError: trips is undefined" });
  const onCrash = vi.fn();
  for (const f of [await fixture(false, { onCrash }), await fixture(true)]) {
    const { proof } = await f.open();
    expect(await (await fetch(f.origin + "/bootstrap")).text()).toContain(forwarded([]));
    expect(await (await f.post("/host", body, { "x-dohc-app-proof": proof })).json()).toEqual({
      recorded: false,
    });
  }
  expect(onCrash).not.toHaveBeenCalled();
  const f = await fixture(true, { onCrash });
  const { proof } = await f.open();
  const headers = { "x-dohc-app-proof": proof };
  const bootstrap = await (await fetch(f.origin + "/bootstrap")).text();
  expect(bootstrap).toContain(forwarded(["crashed"]));
  expect(bootstrap).toContain("dohc-app-error");
  expect((await f.post("/host", body)).status).toBe(404);
  for (const bad of [{}, { message: "a\nb" }, { message: "x".repeat(501) }, { message: 1 }])
    expect((await f.post("/host", hostBody("crashed", bad), headers)).status).toBe(400);
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  expect(await (await f.post("/host", body, headers)).json()).toEqual({ recorded: true });
  expect(onCrash).toHaveBeenCalledExactlyOnceWith("TypeError: trips is undefined");
  now += 4_999;
  expect(await (await f.post("/host", body, headers)).json()).toEqual({ recorded: false });
  now += 1;
  expect(await (await f.post("/host", body, headers)).json()).toEqual({ recorded: true });
  expect(onCrash).toHaveBeenCalledTimes(2);
});

it("counts the finished days before it returns arrivals", async () => {
  const started = Promise.withResolvers<void>();
  const count = Promise.withResolvers<void>();
  const countWorkSummary = vi.fn(() => {
    started.resolve();
    return count.promise;
  });
  const f = await fixture(true, { workSummary: true }, countWorkSummary);
  f.readWorkSummary.mockReturnValue([]);
  const { proof } = await f.open();
  const summary = hostBody("workSummary", { after: 0 });
  const reply = f.post("/host", summary, { "x-dohc-app-proof": proof });
  try {
    expect(
      await Promise.race([started.promise.then(() => "waiting"), reply.then(() => "answered")]),
    ).toBe("waiting");
    expect(f.readWorkSummary).not.toHaveBeenCalled();
    f.readWorkSummary.mockReturnValue([{ id: 1, kind: "page", by: "agent", first: true }]);
  } finally {
    count.resolve();
  }
  expect(await (await reply).json()).toEqual({
    on: true,
    arrivals: [{ id: 1, kind: "page", by: "agent", first: true }],
  });
  f.backend.workSummary.mockReturnValue(null);
  expect(await (await f.post("/host", summary, { "x-dohc-app-proof": proof })).json()).toEqual({
    on: false,
  });
  expect(countWorkSummary).toHaveBeenCalledTimes(1);
});

it("lets work-summary reads wait only in a session's free places, and frees the place of a read the app stopped", async () => {
  let count = Promise.withResolvers<void>();
  const countWorkSummary = vi.fn(() => count.promise);
  const f = await fixture(true, { workSummary: true }, countWorkSummary);
  const { proof } = await f.open();
  const read = (signal?: AbortSignal) =>
    fetch(f.origin + "/host", {
      method: "POST",
      headers: { origin: f.origin, "content-type": "application/json", "x-dohc-app-proof": proof },
      body: JSON.stringify(hostBody("workSummary", { after: 0 })),
      signal,
    });
  const stopped = new AbortController();
  const first = [read(stopped.signal), ...Array.from({ length: 11 }, () => read())];
  await vi.waitFor(() => expect(countWorkSummary).toHaveBeenCalledTimes(12));
  // A session holds 12 requests at once.
  expect(await (await read()).json()).toEqual({ on: false });
  expect(countWorkSummary).toHaveBeenCalledTimes(12);
  stopped.abort();
  await expect(first[0]).rejects.toThrow();
  count.resolve();
  for (const reply of first.slice(1)) expect((await reply).status).toBe(200);
  count = Promise.withResolvers<void>();
  const again = Array.from({ length: 12 }, () => read());
  await vi.waitFor(() => expect(countWorkSummary).toHaveBeenCalledTimes(24));
  count.resolve();
  for (const reply of again) expect((await reply).status).toBe(200);
});

it("asks the agent only from a dohc tab that offers it, after a click, one message per 10 s", async () => {
  const plain = await fixture(true);
  const opened = await plain.open();
  expect(await (await fetch(plain.origin + "/bootstrap")).text()).toContain(forwarded([]));
  const plainHeaders = { "x-dohc-app-proof": opened.proof, "x-dohc-app-activated": "1" };
  expect(
    await (await plain.post("/host", hostBody("askAgent", { text: "hi" }), plainHeaders)).json(),
  ).toBe("unavailable");
  let finish!: (value: "sent") => void;
  const ask = vi.fn((text: string | undefined) =>
    text === "slow"
      ? new Promise<"sent">((resolve) => (finish = resolve))
      : Promise.resolve(text === undefined ? ("ready" as const) : ("sent" as const)),
  );
  const f = await fixture(true, { beginAskAgent: () => ask });
  const { proof } = await f.open();
  const headers = { "x-dohc-app-proof": proof };
  const activated = { ...headers, "x-dohc-app-activated": "1" };
  const post = (body: object, sent: Record<string, string> = activated) =>
    f.post("/host", hostBody("askAgent", body), sent);
  const answer = async (body: object, sent?: Record<string, string>) =>
    (await post(body, sent)).json();
  expect(await answer({ text: "hi" }, headers)).toBe("unavailable");
  expect(ask).not.toHaveBeenCalled();
  for (const body of [{ text: "" }, { text: "bell\u0007" }, { text: 1 }, { more: 1 }])
    expect((await post(body)).status).toBe(400);
  expect((await post({ text: "x".repeat(2001) })).status).toBe(413);
  expect(await answer({})).toBe("ready");
  expect(await answer({ text: "Tock is stuck.\nHelp?" })).toBe("sent");
  expect(await answer({ text: "again" })).toBe("busy");
  // A check for an agent sends nothing, so it waits for neither.
  expect(await answer({})).toBe("ready");
  const start = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(start + 10_001);
  const slow = answer({ text: "slow" });
  await vi.waitFor(() => expect(ask).toHaveBeenLastCalledWith("slow"));
  vi.spyOn(Date, "now").mockReturnValue(start + 30_000);
  expect(await answer({ text: "while sending" })).toBe("busy");
  // A check during a send waits for it too.
  expect(await answer({})).toBe("busy");
  finish("sent");
  expect(await slow).toBe("sent");
  expect(ask.mock.calls).toEqual([[undefined], ["Tock is stuck.\nHelp?"], [undefined], ["slow"]]);
});

it("refuses another open while a file is still opening", async () => {
  const opening = Promise.withResolvers<boolean>();
  const open = vi.fn(() => opening.promise),
    access = vi.fn(() => true);
  const f = await fixture(true, { beginOpenFile: () => open, beginOpenAccess: () => access });
  const { proof } = await f.open();
  const activated = { "x-dohc-app-proof": proof, "x-dohc-app-activated": "1" };
  const first = f.post("/host", hostBody("openFile", { path: "notes.md" }), activated);
  await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
  const other = await f.post("/host", hostBody("openFile", { path: "other.md" }), activated);
  expect(await other.json()).toBe(false);
  expect(await (await f.post("/host", hostBody("openAccess"), activated)).json()).toBe(false);
  opening.resolve(true);
  expect(await (await first).json()).toBe(true);
  expect(open).toHaveBeenCalledOnce();
  expect(access).not.toHaveBeenCalled();
});

it("opens a file whose path has up to 1,024 characters in any script, as the broker allows", async () => {
  const open = vi.fn(async () => true);
  const f = await fixture(true, { beginOpenFile: () => open });
  const { proof } = await f.open();
  const activated = { "x-dohc-app-proof": proof, "x-dohc-app-activated": "1" };
  // The longest path the broker and appFilePath accept, its name three UTF-8 bytes a character.
  const path = `${"文".repeat(1021)}.md`;
  expect(path.length).toBe(1024);
  expect(await (await f.post("/host", hostBody("openFile", { path }), activated)).json()).toBe(
    true,
  );
  expect(open).toHaveBeenCalledExactlyOnceWith(path);
});

it("binds binary upload and authorized binary file operations to the same approved app and enforces 100 MiB cap", async () => {
  const f = await fixture(),
    opened = await f.open(),
    headers = { "x-dohc-app-proof": opened.proof };
  const meta = {
    id: "upload",
    op: "backend.upload",
    idempotencyKey: "upload-1",
    name: "receipt.pdf",
    contentType: "application/pdf",
    byteLength: 4,
  };
  const uploadRes = await fetch(f.origin + "/backend", {
    method: "POST",
    headers: {
      origin: f.origin,
      "content-type": "application/octet-stream",
      "x-dohc-app-meta": encodeURIComponent(JSON.stringify(meta)),
      ...headers,
    },
    body: Buffer.from("%PDF"),
  });
  expect(uploadRes.status).toBe(200);
  expect(f.backend.request.mock.calls.at(-1)?.[1]).toBe("upload");
  expect(f.backend.request.mock.calls.at(-1)?.[2]).toMatchObject({
    authorityRevision: 1,
    idempotencyKey: "upload-1",
    name: "receipt.pdf",
    contentType: "application/pdf",
    bytes: Buffer.from("%PDF"),
  });
  // The default mock echoes the bytes back, past the answer's own limit.
  f.backend.request.mockResolvedValueOnce({ result: {}, revision: 1, replayed: false });
  const large = Buffer.alloc(20 * 1024 * 1024 + 1);
  large.write("%PDF");
  const largeRes = await fetch(f.origin + "/backend", {
    method: "POST",
    headers: {
      origin: f.origin,
      "content-type": "application/octet-stream",
      "x-dohc-app-meta": encodeURIComponent(
        JSON.stringify({ ...meta, id: "large", byteLength: large.byteLength }),
      ),
      ...headers,
    },
    body: large,
  });
  expect(largeRes.status).toBe(200);
  expect(f.backend.request.mock.calls.at(-1)?.[2]).toMatchObject({ byteLength: large.byteLength });
  // The declared length is refused before the body is read.
  const oversizeRes = await fetch(f.origin + "/backend", {
    method: "POST",
    headers: {
      origin: f.origin,
      "content-type": "application/octet-stream",
      "x-dohc-app-meta": encodeURIComponent(
        JSON.stringify({ ...meta, id: "oversize", byteLength: 100 * 1024 * 1024 + 1 }),
      ),
      ...headers,
    },
    body: Buffer.from("%PDF"),
  });
  expect(oversizeRes.status).toBe(413);
  expect(await oversizeRes.json()).toEqual({
    error: "Attachment upload exceeded its limit of 104857600 bytes. It used 104857601 bytes.",
  });
  // A body shorter than its declared length is refused before the app's Collection sees it.
  const calls = f.backend.request.mock.calls.length;
  const short = await fetch(f.origin + "/backend", {
    method: "POST",
    headers: {
      origin: f.origin,
      "content-type": "application/octet-stream",
      "x-dohc-app-meta": encodeURIComponent(
        JSON.stringify({ ...meta, id: "short", byteLength: 5 }),
      ),
      ...headers,
    },
    body: Buffer.from("%PDF"),
  });
  expect(short.status).toBe(400);
  expect(f.backend.request.mock.calls.length).toBe(calls);
  const file = {
    id: "file",
    op: "backend.file",
    fileId: "file_0123456789abcdef",
    operation: "receipt.read",
    input: {},
  };
  expect((await f.post("/backend", file, headers)).status).toBe(400);
  expect((await f.post("/file", invoke, headers)).status).toBe(400);
  const uploadOnFileRoute = await fetch(f.origin + "/file", {
    method: "POST",
    headers: {
      origin: f.origin,
      "content-type": "application/octet-stream",
      "x-dohc-app-meta": encodeURIComponent(JSON.stringify({ ...meta, id: "wrong-route" })),
      ...headers,
    },
    body: Buffer.from("%PDF"),
  });
  expect(uploadOnFileRoute.status).toBe(400);
  expect(f.backend.readBrowserFile).not.toHaveBeenCalled();
  const fileRes = await f.post("/file", file, headers);
  expect(fileRes.status).toBe(200);
  expect(fileRes.headers.get("content-type")).toBe("application/octet-stream");
  expect(JSON.parse(decodeURIComponent(fileRes.headers.get("x-dohc-app-file")!))).toMatchObject({
    fileId: file.fileId,
    byteLength: 4,
  });
  expect(Buffer.from(await fileRes.arrayBuffer())).toEqual(Buffer.from("%PDF"));
  expect(f.backend.readBrowserFile).toHaveBeenCalledWith(
    publicationId,
    { authorityRevision: 1, fileId: file.fileId, operation: file.operation, input: {} },
    expect.any(AbortSignal),
    undefined,
  );
});

it.each([4, 20 * 1024 * 1024 + 1])(
  "waits for a %s-byte upload's answer a minute and the file at 128 KiB/s, and 30 s more, after its last byte",
  async (byteLength) => {
    const f = await fixture(),
      opened = await f.open();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let hold!: (signal: AbortSignal) => void;
    const reached = new Promise<AbortSignal>((resolve) => (hold = resolve));
    f.backend.request.mockImplementationOnce(
      (_publication, _action, _body, signal) =>
        new Promise((_, reject) => {
          hold(signal!);
          signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
        }),
    );
    const body = Buffer.alloc(byteLength);
    body.write("%PDF");
    const answered = fetch(f.origin + "/backend", {
      method: "POST",
      headers: {
        origin: f.origin,
        "content-type": "application/octet-stream",
        "x-dohc-app-proof": opened.proof,
        "x-dohc-app-meta": encodeURIComponent(
          JSON.stringify({
            id: "stuck",
            op: "backend.upload",
            idempotencyKey: "stuck-1",
            name: "receipt.pdf",
            contentType: "application/pdf",
            byteLength,
          }),
        ),
      },
      body,
    });
    // vi.waitFor would advance the fake clock while it polls.
    const held = await reached;
    const deadline = 90_000 + Math.ceil(byteLength / 131.072);
    vi.advanceTimersByTime(deadline - 1);
    expect(held.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect((await answered).status).toBe(503);
  },
);

it.each(["narrow"] as const)("refuses a stale or transferred approval: %s", async (action) => {
  const f = await fixture(),
    opened = await f.open();
  f[action]();
  expect((await f.post("/backend", invoke, { "x-dohc-app-proof": opened.proof })).status).toBe(404);
  expect((await f.post("/status", undefined, { "x-dohc-app-proof": opened.proof })).status).toBe(
    404,
  );
  expect(f.backend.request).not.toHaveBeenCalled();
});

it("separates launch origins and refuses cross-launch proofs", async () => {
  const f = await fixture(),
    first = await f.open();
  const second = new URL(await f.host.launch(publicationId, f.session.signal));
  expect(second.origin).not.toBe(f.origin);
  const response = await fetch(second.origin + "/session", {
    method: "POST",
    headers: { origin: second.origin, "content-type": "application/json" },
    body: JSON.stringify({ handoff: second.hash.slice(1) }),
  });
  expect(response.status).toBe(200);
  expect(
    (
      await fetch(second.origin + "/backend", {
        method: "POST",
        headers: {
          origin: second.origin,
          "content-type": "application/json",
          "x-dohc-app-proof": first.proof,
        },
        body: JSON.stringify(invoke),
      })
    ).status,
  ).toBe(404);
});

it("cancels an in-flight operation when its renderer session ends", async () => {
  const f = await fixture(),
    opened = await f.open();
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  f.backend.request.mockImplementation(async (_pub, _action, body, signal) => {
    started();
    await new Promise<void>((resolve) =>
      signal!.addEventListener("abort", () => resolve(), { once: true }),
    );
    return { result: body, revision: 1, replayed: false };
  });
  const response = f
    .post("/backend", invoke, { "x-dohc-app-proof": opened.proof })
    .catch(() => null);
  await ready;
  f.session.abort();
  expect(await response).toBeNull();
  await expect(f.host.launch(publicationId, f.session.signal)).rejects.toThrow();
});

it("returns only validated app refusals after rechecking current authority", async () => {
  const f = await fixture(),
    opened = await f.open(),
    headers = { "x-dohc-app-proof": opened.proof };
  f.backend.request.mockRejectedValue(
    new AppBackendRuntimeError({ code: "full", message: "This session is full." }),
  );
  const response = await f.post("/backend", invoke, headers);
  expect(response.status).toBe(200);
  expect(response.headers.get("x-dohc-app-refusal")).toBe("1");
  expect(await response.json()).toEqual({ code: "full", message: "This session is full." });
  f.backend.request.mockRejectedValue(new Error("private implementation failure"));
  const internal = await f.post("/backend", invoke, headers);
  expect(internal.status).toBe(404);
  expect(internal.headers.get("x-dohc-app-refusal")).toBeNull();
  expect(await internal.text()).toBe("");
  f.backend.request.mockImplementation(async () => {
    f.narrow();
    throw new AppBackendRuntimeError({ code: "full", message: "Private data after revocation" });
  });
  const stale = await f.post("/backend", invoke, headers);
  expect(stale.status).toBe(404);
  expect(await stale.text()).toBe("");
});
it("pauses the bootstrap's change feed while the page is hidden and catches up once when shown", async () => {
  const lifetime = new AbortController(),
    session = new AbortController();
  const bytes = Buffer.from("document.getElementById('root').textContent='Live app';");
  const host = await createLocalAppLaunchHost({
    backend: {
      browserPublication: () => ({
        authorityRevision: 1,
        files: [
          {
            path: "bundle.js",
            contentType: "text/javascript; charset=utf-8",
            sha256: createHash("sha256").update(bytes).digest("hex"),
            byteLength: bytes.length,
            bytes,
          },
        ],
      }),
      assertBrowserPublication: () => {},
      request: vi.fn(async () => ({})),
      readBrowserFile: vi.fn(async () => ({})),
      datasetRevisions: () => ({ expenses: 1 }),
      subscribeDatasetChanges: () => () => {},
    },
    lifetime: lifetime.signal,
  });
  hosts.push(host);
  const managed = await host.launchSession(publicationId, session.signal, { keepAlive: true });
  const html = await (await fetch(new URL(managed.url).origin + "/bootstrap")).text();
  const loop = /let since=\{\},backoff=500;.*?void watch\(\);/.exec(html)?.[0];
  expect(loop).toBeDefined();

  const page = Object.assign(new EventTarget(), { hidden: true });
  const show = (hidden: boolean) => {
    page.hidden = hidden;
    page.dispatchEvent(new Event("visibilitychange"));
  };
  const replies: ((changed: { dataset: string; revision: number }[]) => void)[] = [];
  const feed = vi.fn((_path: string, init: { body: string }) =>
    new Promise<{ status: number; ok: boolean; json(): Promise<unknown> }>((resolve) =>
      replies.push((changed) =>
        resolve({ status: 200, ok: true, json: async () => ({ changed }) }),
      ),
    ).then((reply) => (void init, reply)),
  );
  const notifyDatasetChanged = vi.fn();
  const pageLifetime = new AbortController();
  new Function("document", "fetch", "lifetime", "broker", "proof", `let stopped=false;${loop}`)(
    page,
    feed,
    pageLifetime,
    { notifyDatasetChanged },
    "proof",
  );
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const since = (call: number) => JSON.parse(feed.mock.calls[call]![1].body).since;

  // A page that opens hidden asks for nothing until it is shown.
  await settle();
  expect(feed).not.toHaveBeenCalled();
  show(false);
  await settle();
  expect(feed).toHaveBeenCalledTimes(1);
  expect(since(0)).toEqual({});

  // Hidden while a request is held: that answer still lands, then the feed waits.
  show(true);
  replies[0]!([{ dataset: "expenses", revision: 2 }]);
  await settle();
  expect(notifyDatasetChanged).toHaveBeenCalledWith("expenses", 2);
  show(true);
  await settle();
  expect(feed).toHaveBeenCalledTimes(1);

  // Shown again, one request picks up everything after what the page already has.
  show(false);
  await settle();
  expect(feed).toHaveBeenCalledTimes(2);
  expect(since(1)).toEqual({ expenses: 2 });
  pageLifetime.abort();
});

it("gives dohc-dev one link that outlasts each build", async () => {
  const f = await fixture();
  const secret = "s".repeat(43),
    onCrash = vi.fn(),
    launch = (port: number) =>
      f.host.launchSession(publicationId, f.session.signal, { dev: { port, secret, onCrash } });
  const first = await launch(0),
    { origin, port } = new URL(first.url);
  expect(first.url).toBe(`${origin}/bootstrap#${secret}`);
  const post = (path: string, proof = secret, body?: unknown) =>
    fetch(origin + path, {
      method: "POST",
      headers: {
        origin,
        // A kept connection would end with the build it belongs to.
        connection: "close",
        "content-type": "application/json",
        "x-dohc-app-proof": proof,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const build = async () => (await post("/status")).headers.get("x-dohc-app-build");

  // The page and every refresh or second tab open the app with the same secret, and nothing else does.
  for (let i = 0; i < 2; i++) expect((await post("/resume")).status).toBe(200);
  expect((await post("/resume", "t".repeat(43))).status).toBe(404);
  expect((await post("/status", "t".repeat(43))).status).toBe(404);
  const before = await build();
  expect(before).toBeTruthy();
  expect(await build()).toBe(before);

  await post("/host", secret, hostBody("crashed", { message: "it broke" }));
  expect(onCrash).toHaveBeenCalledWith("it broke");

  await first.stop();
  const second = await launch(Number(port));
  expect(second.url).toBe(first.url);
  expect((await post("/resume")).status).toBe(200);
  expect(await build()).not.toBe(before);

  // An approved app's page ends by itself and never carries a build.
  const { proof } = await f.open();
  const status = await f.post("/status", undefined, { "x-dohc-app-proof": proof });
  expect(status.headers.has("x-dohc-app-build")).toBe(false);
});

it("reloads a dohc-dev page for the next build, and says when dohc-dev stopped", async () => {
  vi.useFakeTimers();
  const f = await fixture();
  const session = await f.host.launchSession(publicationId, f.session.signal, {
    dev: { port: 0, secret: "s".repeat(43), onCrash() {} },
  });
  const html = await (await fetch(new URL(session.url).origin + "/bootstrap")).text();
  const watch = /let misses=0,leaving=false;.*?setTimeout\(look,500\);(?=\s)/.exec(html)?.[0];
  expect(watch).toBeDefined();
  const [, build] = /!=="([^"]+)"/.exec(watch!)!;
  const page = (answer: () => string | null) => {
    const reload = vi.fn(),
      stop = vi.fn();
    new Function("fetch", "proof", "addEventListener", "location", "stop", watch!)(
      async () => ({
        ok: answer() !== null,
        headers: new Headers({ "x-dohc-app-build": answer()! }),
      }),
      "proof",
      () => {},
      { reload },
      stop,
    );
    return { reload, stop };
  };
  let running: string | null = build!;
  const open = page(() => running);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(open.reload).not.toHaveBeenCalled();
  // The next build takes the port over within a few looks.
  running = null;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(open.stop).not.toHaveBeenCalled();
  running = "next";
  await vi.advanceTimersByTimeAsync(500);
  expect(open.reload).toHaveBeenCalledTimes(1);

  running = null;
  const left = page(() => running);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(left.stop).toHaveBeenCalledTimes(1);
  expect(left.stop.mock.calls[0]![0]).toContain("dohc-dev is not answering.");
  running = build!;
  await vi.advanceTimersByTimeAsync(500);
  expect(left.reload).toHaveBeenCalledTimes(1);
});
