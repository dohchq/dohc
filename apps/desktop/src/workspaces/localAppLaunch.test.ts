import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { AppBackendRuntimeError } from "@dohc/app-backend-runtime";
import {
  createLocalAppLaunchHost,
  LocalAppConflictError,
  LocalAppNeedsApprovalError,
  LocalAppRateLimitError,
  LocalAppUnavailableError,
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
it("lets the app frame's navigations reach main's gate only in dohc's tab", async () => {
  const f = await fixture(true);
  expect((await fetch(f.origin + "/bootstrap")).headers.get("content-security-policy")).toContain(
    "frame-src 'self' http: https: mailto:;",
  );
});
it("exposes a managed session that closes its listener and reports approval changes", async () => {
  const f = await fixture();
  const managed = await f.host.launchSession(publicationId, f.session.signal);
  expect(managed.isAlive()).toBe(true);
  f.narrow();
  expect(managed.isAlive()).toBe(false);
  expect(managed.ended.reason).toBe("needs-approval");
  await managed.stop();
  await expect(fetch(managed.url)).rejects.toThrow();
});
it("stops a managed session explicitly and releases its staged slot", async () => {
  const f = await fixture();
  const managed = await f.host.launchSession(publicationId, f.session.signal);
  await managed.stop();
  expect(managed.ended.reason).toBe("ended");
  expect(managed.isAlive()).toBe(false);
  await expect(fetch(managed.url)).rejects.toThrow();
  const next = await f.host.launchSession(publicationId, f.session.signal);
  await next.stop();
});
it("resumes a refreshed parent using its origin-bound proof and freshly checked approved bundle", async () => {
  const f = await fixture();
  expect((await f.post("/resume")).status).toBe(404);
  const opened = await f.open(),
    headers = { "x-dohc-app-proof": opened.proof };
  const response = await f.post("/resume", undefined, headers);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(opened);
  expect(f.backend.browserPublication).toHaveBeenCalledTimes(2);
  expect((await f.post("/resume", undefined, { ...headers, origin: "null" })).status).toBe(404);
  f.narrow();
  expect((await f.post("/resume", undefined, headers)).status).toBe(404);
});
it("keeps proof only in the trusted parent's session storage and does not close on refresh", async () => {
  const f = await fixture(),
    response = await fetch(f.origin + "/bootstrap"),
    html = await response.text();
  expect(html).toContain("sessionStorage.getItem(key)");
  expect(html).toContain("sessionStorage.setItem(key,value)");
  expect(html).toContain(
    "addEventListener('pagehide',()=>{stopped=true;lifetime.abort();frame?.remove();}",
  );
  expect(html).not.toContain("addEventListener('pagehide',stop");
  const opened = await f.open();
  expect(opened.html).not.toContain("dohc-local-app-proof");
});
it("routes a scoped pending submission request without accepting renderer authority", async () => {
  const f = await fixture(),
    opened = await f.open(),
    headers = { "x-dohc-app-proof": opened.proof };
  const attempt = {
    id: "attempt",
    op: "backend.attempt",
    operation: "submit",
    request: { action: "save", idempotencyKey: "retry", input: { name: "Mom" } },
  };
  expect((await f.post("/backend", attempt, headers)).status).toBe(200);
  expect(f.backend.request).toHaveBeenCalledWith(
    publicationId,
    "attempt",
    { authorityRevision: 1, operation: "submit", ...attempt.request },
    expect.any(AbortSignal),
    false,
  );
  expect(
    (
      await f.post(
        "/backend",
        { ...attempt, request: { ...attempt.request, principal: "other" } },
        headers,
      )
    ).status,
  ).toBe(404);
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
  );
});

// launch() hands its URL to whoever asked, such as an agent through the CLI, which can then send any header with the
// session's proof. Only dohc's own tab, whose URL stays in main, can credit a write to a click.
it("credits no click to a session launched for a browser, whatever its requests claim", async () => {
  const f = await fixture(),
    opened = await f.open(),
    headers = { "x-dohc-app-proof": opened.proof, "x-dohc-app-activated": "1" };
  expect((await f.post("/backend", invoke, headers)).status).toBe(200);
  expect(f.backend.request.mock.calls.at(-1)?.[4]).toBe(false);
  expect(
    (
      await f.post(
        "/backend",
        {
          id: "create",
          op: "collection.create",
          idempotencyKey: "response-1",
          fields: { destination: "Tokyo" },
        },
        headers,
      )
    ).status,
  ).toBe(200);
  expect(f.backend.request.mock.calls.at(-1)?.[4]).toBe(false);
});
it("takes a click from the bootstrap's header and never from the app's request", async () => {
  const f = await fixture(true),
    opened = await f.open(),
    headers = { "x-dohc-app-proof": opened.proof };
  const create = {
    id: "create",
    op: "collection.create",
    idempotencyKey: "response-1",
    fields: { destination: "Tokyo" },
  };
  for (const [value, activated] of [
    ["1", true],
    ["0", false],
    ["true", false],
    ["", false],
  ] as const) {
    expect(
      (await f.post("/backend", invoke, { ...headers, "x-dohc-app-activated": value })).status,
    ).toBe(200);
    expect(f.backend.request.mock.calls.at(-1)?.[4]).toBe(activated);
    expect(
      (await f.post("/backend", create, { ...headers, "x-dohc-app-activated": value })).status,
    ).toBe(200);
    expect(f.backend.request.mock.calls.at(-1)?.[4]).toBe(activated);
  }
  const calls = f.backend.request.mock.calls.length;
  for (const body of [
    { ...invoke, activated: true },
    { ...create, activated: true },
  ])
    expect(
      (await f.post("/backend", body, { ...headers, "x-dohc-app-activated": "0" })).status,
    ).toBe(400);
  expect(f.backend.request).toHaveBeenCalledTimes(calls);
  const html = await (await fetch(f.origin + "/bootstrap")).text();
  expect(html).toContain("'x-dohc-app-activated':request.activated?'1':'0'");
  expect(html).toContain("navigator.userActivation?.isActive");
});

it("records an app's notice for dohc's own tab, one per cooldown, and only single lines within limits", async () => {
  const onNotice = vi.fn();
  const f = await fixture(true, { onNotice }),
    opened = await f.open(),
    headers = { "x-dohc-app-proof": opened.proof };
  expect(await (await fetch(f.origin + "/bootstrap")).text()).toContain("fetch('/notice'");
  for (const body of [
    { message: "Import failed\nat row 3" },
    { message: "x".repeat(201) },
    { message: " " },
    { message: "Import failed", detail: "y".repeat(501) },
    { message: "Import failed", retry: true },
  ])
    expect((await f.post("/notice", body, headers)).status).toBe(400);
  expect((await f.post("/notice", { message: "Import failed" })).status).toBe(404);
  expect(onNotice).not.toHaveBeenCalled();

  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const notice = { message: "Bank import stopped at row 40", detail: "Row 40 has no date." };
  const first = await f.post("/notice", notice, headers);
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual({ recorded: true });
  expect(onNotice).toHaveBeenCalledWith(notice);
  const soon = await f.post("/notice", { message: "Again" }, headers);
  expect(await soon.json()).toEqual({ recorded: false });
  expect(onNotice).toHaveBeenCalledTimes(1);
  now += 5_000;
  expect(await (await f.post("/notice", { message: "Again" }, headers)).json()).toEqual({
    recorded: true,
  });
  expect(onNotice).toHaveBeenLastCalledWith({ message: "Again" });

  const browser = await f.host.launchSession(publicationId, f.session.signal, { onNotice });
  const origin = new URL(browser.url).origin;
  const send = (path: string, body: unknown, extra: Record<string, string> = {}) =>
    fetch(origin + path, {
      method: "POST",
      headers: { origin, "content-type": "application/json", ...extra },
      body: JSON.stringify(body),
    });
  const session = (await (
    await send("/session", { handoff: new URL(browser.url).hash.slice(1) })
  ).json()) as { proof: string };
  expect(await (await fetch(origin + "/bootstrap")).text()).not.toContain("/notice");
  expect(
    (await send("/notice", { message: "Import failed" }, { "x-dohc-app-proof": session.proof }))
      .status,
  ).toBe(404);
  expect(onNotice).toHaveBeenCalledTimes(2);
  await browser.stop();
});

it("exposes /open only with a dohc tab action, its proof, and a recent activation", async () => {
  const body = { table: "00000000-0000-4000-8000-000000000001", history: true };
  const show = vi.fn(() => true);
  const beginOpenCollection = vi.fn(() => show);
  for (const f of [await fixture(false, { beginOpenCollection }), await fixture(true)]) {
    const { proof } = await f.open();
    expect(await (await fetch(f.origin + "/bootstrap")).text()).not.toContain("fetch('/open'");
    expect(
      (
        await f.post("/open", body, {
          "x-dohc-app-proof": proof,
          "x-dohc-app-activated": "1",
        })
      ).status,
    ).toBe(404);
    expect(f.backend.openCollection).not.toHaveBeenCalled();
  }
  const f = await fixture(true, { beginOpenCollection });
  const { proof } = await f.open();
  const headers = { "x-dohc-app-proof": proof, "x-dohc-app-activated": "1" };
  const bootstrap = await (await fetch(f.origin + "/bootstrap")).text();
  expect(bootstrap).toContain("fetch('/open'");
  expect(bootstrap).toContain("'x-dohc-app-activated':a.activated?'1':'0'");
  expect((await f.post("/open", body, { "x-dohc-app-activated": "1" })).status).toBe(404);
  expect(await (await f.post("/open", body, { "x-dohc-app-proof": proof })).json()).toBe(false);
  expect(beginOpenCollection).not.toHaveBeenCalled();
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  expect(await (await f.post("/open", body, headers)).json()).toBe(true);
  expect(show).toHaveBeenCalledExactlyOnceWith({
    datasetPath: "orders/dataset.json",
    datasetId: "00000000-0000-4000-8000-000000000002",
    tableId: body.table,
    history: true,
  });
  now += 4_999;
  expect(await (await f.post("/open", body, headers)).json()).toBe(false);
  expect(f.backend.openCollection).toHaveBeenCalledTimes(1);
  now += 1;
  expect(
    await (
      await f.post("/open", { ...body, datasetPath: "unrelated/dataset.json" }, headers)
    ).json(),
  ).toBe(false);
  expect(f.backend.openCollection).toHaveBeenCalledTimes(1);
  now += 5_000;
  expect(await (await f.post("/open", body, headers)).json()).toBe(true);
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
  const reply = f.post("/work-summary", { after: 0 }, { "x-dohc-app-proof": proof });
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
  expect(
    await (await f.post("/work-summary", { after: 0 }, { "x-dohc-app-proof": proof })).json(),
  ).toEqual({ on: false });
  expect(countWorkSummary).toHaveBeenCalledTimes(1);
});

it("does not acknowledge an arrival if approval changes while a read waits", async () => {
  const started = Promise.withResolvers<void>();
  const count = Promise.withResolvers<void>();
  const f = await fixture(true, { workSummary: true }, () => {
    started.resolve();
    return count.promise;
  });
  const { proof } = await f.open();
  const reply = f.post("/work-summary", { after: 1 }, { "x-dohc-app-proof": proof });
  try {
    expect(
      await Promise.race([started.promise.then(() => "waiting"), reply.then(() => "answered")]),
    ).toBe("waiting");
    f.narrow();
  } finally {
    count.resolve();
  }
  expect((await reply).status).toBe(404);
  expect(f.readWorkSummary).not.toHaveBeenCalled();
});

it("answers the work summary only to a Main tab that offers it, and opens access only after a click", async () => {
  for (const f of [await fixture(false, { workSummary: true }), await fixture(true)]) {
    const { proof } = await f.open();
    const bootstrap = await (await fetch(f.origin + "/bootstrap")).text();
    expect(bootstrap).not.toContain("/work-summary");
    expect(bootstrap).not.toContain("/open-access");
    const headers = { "x-dohc-app-proof": proof, "x-dohc-app-activated": "1" };
    expect((await f.post("/work-summary", { after: 0 }, headers)).status).toBe(404);
    expect((await f.post("/open-access", undefined, headers)).status).toBe(404);
  }
  const opened = vi.fn(() => true);
  const f = await fixture(true, { workSummary: true, beginOpenAccess: () => opened });
  const { proof } = await f.open();
  const headers = { "x-dohc-app-proof": proof };
  expect((await f.post("/work-summary", { after: 0 })).status).toBe(404);
  expect(await (await f.post("/work-summary", { after: 0 }, headers)).json()).toEqual({
    on: true,
    arrivals: [{ id: 1, kind: "page", by: "agent", first: true }],
  });
  for (const body of [{}, { after: -1 }, { after: 1.5 }, { after: "0" }, { after: 0, more: 1 }])
    expect((await f.post("/work-summary", body, headers)).status).toBe(400);
  f.backend.workSummary.mockReturnValue(null);
  expect(await (await f.post("/work-summary", { after: 0 }, headers)).json()).toEqual({
    on: false,
  });
  expect(await (await f.post("/open-access", undefined, headers)).json()).toBe(false);
  expect(opened).not.toHaveBeenCalled();
  const activated = { ...headers, "x-dohc-app-activated": "1" };
  expect(await (await f.post("/open-access", undefined, activated)).json()).toBe(true);
  expect(await (await f.post("/open-access", undefined, activated)).json()).toBe(false);
  expect(opened).toHaveBeenCalledOnce();
});

it("asks the agent only from a dohc tab that offers it, after a click, one message per 10 s", async () => {
  const plain = await fixture(true);
  const opened = await plain.open();
  expect(await (await fetch(plain.origin + "/bootstrap")).text()).not.toContain("/ask-agent");
  const plainHeaders = { "x-dohc-app-proof": opened.proof, "x-dohc-app-activated": "1" };
  expect((await plain.post("/ask-agent", { text: "hi" }, plainHeaders)).status).toBe(404);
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
  const answer = async (body: unknown, sent: Record<string, string> = activated) =>
    (await f.post("/ask-agent", body, sent)).json();
  expect(await answer({ text: "hi" }, headers)).toBe("unavailable");
  expect(ask).not.toHaveBeenCalled();
  for (const body of [
    { text: "" },
    { text: "x".repeat(2001) },
    { text: "bell\u0007" },
    { text: 1 },
    { more: 1 },
  ])
    expect((await f.post("/ask-agent", body, activated)).status).toBe(400);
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
  finish("sent");
  expect(await slow).toBe("sent");
  expect(ask.mock.calls).toEqual([[undefined], ["Tock is stuck.\nHelp?"], [undefined], ["slow"]]);
});

it("waits 10 s only after a message is sent, not after setup or a failed send", async () => {
  const ask = vi
    .fn<(text: string | undefined) => Promise<"setup" | "sent">>()
    .mockRejectedValueOnce(new Error("The chat closed."))
    .mockResolvedValueOnce("setup")
    .mockResolvedValue("sent");
  const f = await fixture(true, { beginAskAgent: () => ask });
  const { proof } = await f.open();
  const activated = { "x-dohc-app-proof": proof, "x-dohc-app-activated": "1" };
  const answer = async (text: string) => (await f.post("/ask-agent", { text }, activated)).json();
  expect(await answer("Tock is stuck.")).toBe("unavailable");
  expect(await answer("Tock is stuck.")).toBe("setup");
  expect(await answer("Tock is stuck.")).toBe("sent");
  expect(await answer("again")).toBe("busy");
  expect(ask).toHaveBeenCalledTimes(3);
});

it("opens a file only from a dohc tab that offers it, after a click", async () => {
  const open = vi.fn(async (path: string) => path === "notes.md");
  const f = await fixture(true, { beginOpenFile: () => open });
  const { proof } = await f.open();
  const headers = { "x-dohc-app-proof": proof };
  expect(await (await f.post("/open-file", { path: "notes.md" }, headers)).json()).toBe(false);
  expect(open).not.toHaveBeenCalled();
  const activated = { ...headers, "x-dohc-app-activated": "1" };
  // A path that opens nothing doesn't keep the next press waiting.
  expect(await (await f.post("/open-file", { path: "gone.md" }, activated)).json()).toBe(false);
  expect(await (await f.post("/open-file", { path: "notes.md" }, activated)).json()).toBe(true);
  expect(await (await f.post("/open-file", { path: "notes.md" }, activated)).json()).toBe(false);
  expect(open.mock.calls).toEqual([["gone.md"], ["notes.md"]]);
});

it("opens a file whose path has up to 1,024 characters in any script, as the broker allows", async () => {
  const open = vi.fn(async () => true);
  const f = await fixture(true, { beginOpenFile: () => open });
  const { proof } = await f.open();
  const activated = { "x-dohc-app-proof": proof, "x-dohc-app-activated": "1" };
  // The longest path the broker and appFilePath accept, its name three UTF-8 bytes a character.
  const path = `${"文".repeat(1021)}.md`;
  expect(path.length).toBe(1024);
  expect(await (await f.post("/open-file", { path }, activated)).json()).toBe(true);
  expect(open).toHaveBeenCalledExactlyOnceWith(path);
});

it("passes the window a record an app asks to edit by its key, and refuses an ID no record has or a record with History", async () => {
  const show = vi.fn(() => true);
  const f = await fixture(true, { beginOpenCollection: () => show });
  const { proof } = await f.open();
  const headers = { "x-dohc-app-proof": proof, "x-dohc-app-activated": "1" };
  const table = "00000000-0000-4000-8000-000000000001";
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  for (const body of [
    ...[7.5, 2 ** 53, "", "x".repeat(1025), null, [7]].map((record) => ({
      table,
      history: false,
      record,
    })),
    { table, history: true, record: 7 },
  ]) {
    expect(await (await f.post("/open", body, headers)).json()).toBe(false);
    now += 5_000;
  }
  expect(f.backend.openCollection).not.toHaveBeenCalled();
  expect(
    await (await f.post("/open", { table, history: false, record: "line 7" }, headers)).json(),
  ).toBe(true);
  expect(show).toHaveBeenCalledExactlyOnceWith({
    datasetPath: "orders/dataset.json",
    datasetId: "00000000-0000-4000-8000-000000000002",
    tableId: table,
    history: false,
    recordKey: '"line 7"',
  });
  now += 5_000;
  expect(await (await f.post("/open", { table, history: false, record: 7 }, headers)).json()).toBe(
    true,
  );
  expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ recordKey: "7" }));
});
it("carries exact Collection list and create requests and answers an unavailable engine with 503", async () => {
  const f = await fixture(),
    opened = await f.open(),
    headers = { "x-dohc-app-proof": opened.proof };
  const list = { id: "list", op: "collection.list", limit: 10, afterPath: "trip/responses/a.md" };
  const create = {
    id: "create",
    op: "collection.create",
    idempotencyKey: "response-1",
    fields: { destination: "Tokyo" },
  };
  expect((await f.post("/backend", list, headers)).status).toBe(200);
  expect(f.backend.request).toHaveBeenLastCalledWith(
    publicationId,
    "list",
    { authorityRevision: 1, limit: 10, afterPath: list.afterPath },
    expect.any(AbortSignal),
    false,
  );
  expect((await f.post("/backend", create, headers)).status).toBe(200);
  expect(f.backend.request).toHaveBeenLastCalledWith(
    publicationId,
    "create",
    { authorityRevision: 1, idempotencyKey: "response-1", fields: { destination: "Tokyo" } },
    expect.any(AbortSignal),
    false,
  );
  for (const body of [
    { ...list, limit: 0 },
    { ...list, authorityRevision: 9 },
    { ...create, path: "elsewhere.md" },
    { ...create, authorityRevision: 9 },
  ])
    expect((await f.post("/backend", body, headers)).status).toBe(400);
  expect((await f.post("/backend", { ...create, idempotencyKey: "bad key" }, headers)).status).toBe(
    404,
  );
  expect(
    (await f.post("/backend", { ...create, fields: { note: "x".repeat(17_000) } }, headers)).status,
  ).toBe(413);
  expect(f.backend.request).toHaveBeenCalledTimes(2);
  f.backend.request.mockRejectedValueOnce(
    new LocalAppUnavailableError("The workspace engine did not answer."),
  );
  expect((await f.post("/backend", list, headers)).status).toBe(503);
  f.backend.request.mockRejectedValueOnce(
    new Error("This app is not approved for document Collection access."),
  );
  expect((await f.post("/backend", list, headers)).status).toBe(404);
});

it("binds binary upload and authorized binary file operations to the same approved app and enforces 20 MiB cap", async () => {
  const f = await fixture(),
    opened = await f.open(),
    headers = { "x-dohc-app-proof": opened.proof };
  const meta = {
    id: "upload",
    op: "backend.upload",
    idempotencyKey: "upload-1",
    name: "receipt.pdf",
    contentType: "application/pdf",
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
  const oversize = Buffer.alloc(20 * 1024 * 1024 + 1);
  const oversizeRes = await fetch(f.origin + "/backend", {
    method: "POST",
    headers: {
      origin: f.origin,
      "content-type": "application/octet-stream",
      "x-dohc-app-meta": encodeURIComponent(JSON.stringify({ ...meta, id: "oversize" })),
      ...headers,
    },
    body: oversize,
  });
  expect(oversizeRes.status).toBe(413);
  expect(await oversizeRes.json()).toEqual({
    error: expect.stringMatching(/20971520 bytes.*bytes/),
  });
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
  );
});

it.each(["narrow", "share"] as const)(
  "refuses a stale or transferred approval: %s",
  async (action) => {
    const f = await fixture(),
      opened = await f.open();
    f[action]();
    expect((await f.post("/backend", invoke, { "x-dohc-app-proof": opened.proof })).status).toBe(
      404,
    );
    expect((await f.post("/status", undefined, { "x-dohc-app-proof": opened.proof })).status).toBe(
      404,
    );
    expect(f.backend.request).not.toHaveBeenCalled();
  },
);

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

it("queues a launch beyond two staged ones and stops all launch listeners with workspace lifetime", async () => {
  const f = await fixture();
  await f.host.launch(publicationId, f.session.signal);
  const waiting = f.host.launch(publicationId, f.session.signal).catch((error: unknown) => error);
  f.lifetime.abort("closed");
  await f.host.close();
  expect(await waiting).toBe("closed");
  await expect(fetch(f.origin + "/bootstrap")).rejects.toThrow();
});

const handOff = async (url: string) => {
  const { origin, hash } = new URL(url);
  const response = await fetch(origin + "/session", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ handoff: hash.slice(1) }),
  });
  expect(response.status).toBe(200);
};
const track = <T>(promise: Promise<T>) => {
  const state = {
    settled: false,
    promise: promise.finally(() => {
      state.settled = true;
    }),
  };
  return state;
};

it("opens a third launch when one of two staged launches loads its page", async () => {
  const f = await fixture();
  await f.host.launch(publicationId, f.session.signal);
  const third = track(f.host.launch(publicationId, f.session.signal));
  expect((await fetch(f.origin + "/bootstrap")).status).toBe(200);
  expect(third.settled).toBe(false);
  expect(f.backend.browserPublication).toHaveBeenCalledTimes(2);
  await f.open();
  await handOff(await third.promise);
});

it("opens waiting launches in the order they started", async () => {
  const f = await fixture();
  const second = await f.host.launch(publicationId, f.session.signal),
    order: string[] = [];
  const earlier = f.host.launch(publicationId, f.session.signal).then((url) => {
    order.push("earlier");
    return url;
  });
  const later = f.host.launch(publicationId, f.session.signal).then((url) => {
    order.push("later");
    return url;
  });
  await f.open();
  await Promise.race([earlier, later]);
  expect(order).toEqual(["earlier"]);
  await handOff(second);
  await later;
  expect(order).toEqual(["earlier", "later"]);
});

it("removes an aborted waiting launch without letting it block the next one", async () => {
  const f = await fixture();
  await f.host.launch(publicationId, f.session.signal);
  const cancel = new AbortController();
  const aborted = f.host.launch(publicationId, cancel.signal).catch((error: unknown) => error);
  const next = track(f.host.launch(publicationId, f.session.signal));
  cancel.abort("tab closed");
  expect(await aborted).toBe("tab closed");
  expect(next.settled).toBe(false);
  expect(f.backend.browserPublication).toHaveBeenCalledTimes(2);
  await f.open();
  await handOff(await next.promise);
});

it("rejects waiting launches when the host closes", async () => {
  const f = await fixture();
  await f.host.launch(publicationId, f.session.signal);
  const waiting = f.host.launch(publicationId, f.session.signal).catch((error: unknown) => error);
  await f.host.close();
  expect(await waiting).toEqual(Error("The local app session ended."));
  await expect(f.host.launch(publicationId, f.session.signal)).rejects.toThrow("Close another app");
});

it("counts waiting launches against the session limit and refuses past it at once", async () => {
  const f = await fixture();
  await f.open();
  for (let opened = 1; opened < 13; opened++)
    await handOff(await f.host.launch(publicationId, f.session.signal));
  const staged = await f.host.launch(publicationId, f.session.signal);
  await f.host.launch(publicationId, f.session.signal);
  const waiting = track(f.host.launch(publicationId, f.session.signal));
  await expect(f.host.launch(publicationId, f.session.signal)).rejects.toThrow("Close another app");
  expect(waiting.settled).toBe(false);
  await handOff(staged);
  await handOff(await waiting.promise);
  await expect(f.host.launch(publicationId, f.session.signal)).rejects.toThrow("Close another app");
});

it("releases an authenticated closed launch and never lets another origin close it", async () => {
  const f = await fixture(),
    opened = await f.open(),
    headers = { "x-dohc-app-proof": opened.proof };
  expect((await f.post("/close", undefined, { ...headers, origin: "null" })).status).toBe(404);
  expect((await f.post("/close")).status).toBe(404);
  expect((await f.post("/status", undefined, headers)).status).toBe(204);
  expect((await f.post("/close", undefined, headers)).status).toBe(204);
  await expect
    .poll(async () => {
      try {
        return (await fetch(f.origin + "/bootstrap")).status;
      } catch {
        return null;
      }
    })
    .toBeNull();
});

it("renews a short active lease and expires a launch after its browser disappears", async () => {
  const f = await fixture(),
    opened = await f.open(),
    headers = { "x-dohc-app-proof": opened.proof };
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  now += 80_000;
  expect((await f.post("/status", undefined, headers)).status).toBe(204);
  now += 80_000;
  expect((await f.post("/status", undefined, headers)).status).toBe(204);
  now += 90_001;
  expect((await f.post("/backend", invoke, headers)).status).toBe(404);
  expect(f.backend.request).not.toHaveBeenCalled();
});
it("never extends the hard session lifetime through resume", async () => {
  const f = await fixture(),
    opened = await f.open(),
    headers = { "x-dohc-app-proof": opened.proof };
  const started = Date.now();
  let now = started;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  for (let elapsed = 80_000; elapsed < 30 * 60_000; elapsed += 80_000) {
    now = started + elapsed;
    expect((await f.post("/resume", undefined, headers)).status).toBe(200);
  }
  now = started + 30 * 60_000 + 1;
  expect((await f.post("/resume", undefined, headers)).status).toBe(404);
});
it("keeps an in-dohc session alive without heartbeats or a hard cap", async () => {
  const f = await fixture(true),
    opened = await f.open();
  const html = await (await fetch(f.origin + "/bootstrap")).text();
  expect(html).not.toContain("setTimeout(stop,1800000)");
  expect(html).not.toContain("setTimeout(poll");
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 2 * 60 * 60_000);
  expect(f.managed!.isAlive()).toBe(true);
  expect((await f.post("/resume", undefined, { "x-dohc-app-proof": opened.proof })).status).toBe(
    200,
  );
  await f.managed!.stop();
  expect(f.managed!.isAlive()).toBe(false);
});
it("ends an in-dohc session when its Collection approval check refuses", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const f = await fixture(true);
  await f.open();
  f.backend.checkBrowserPublication.mockRejectedValue(Error("The Collection schema changed."));
  await vi.advanceTimersByTimeAsync(15_000);
  expect(f.managed!.ended.reason).toBe("needs-approval");
  await f.managed!.stop();
});
it("refuses a launch whose Collection approval no longer holds as needing approval", async () => {
  const f = await fixture();
  f.backend.checkBrowserPublication.mockRejectedValueOnce(Error("The Collection schema changed."));
  await expect(f.host.launch(publicationId, f.session.signal)).rejects.toBeInstanceOf(
    LocalAppNeedsApprovalError,
  );
  f.backend.checkBrowserPublication.mockRejectedValueOnce(
    new LocalAppUnavailableError("The engine did not answer."),
  );
  await expect(f.host.launch(publicationId, f.session.signal)).rejects.toBeInstanceOf(
    LocalAppUnavailableError,
  );
});
it("keeps an in-dohc session during temporary engine unavailability", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const f = await fixture(true);
  await f.open();
  f.backend.checkBrowserPublication.mockRejectedValue(
    new LocalAppUnavailableError("The engine did not answer."),
  );
  await vi.advanceTimersByTimeAsync(15_000);
  expect(f.managed!.isAlive()).toBe(true);
  await f.managed!.stop();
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

it("routes readOnly: true backend.invoke to query and rejects invalid readOnly values", async () => {
  const f = await fixture(),
    opened = await f.open(),
    headers = { "x-dohc-app-proof": opened.proof };
  expect((await f.post("/backend", { ...invoke, readOnly: false }, headers)).status).toBe(400);
  expect(f.backend.request).not.toHaveBeenCalled();
  expect((await f.post("/backend", { ...invoke, readOnly: true }, headers)).status).toBe(200);
  expect(f.backend.request).toHaveBeenCalledWith(
    publicationId,
    "query",
    {
      authorityRevision: 1,
      operation: "register",
      idempotencyKey: "attempt-1",
      input: { count: 1 },
    },
    expect.any(AbortSignal),
    false,
  );
});

it("carries an owner's bulk invoke while other requests keep standard limits", async () => {
  const f = await fixture(),
    opened = await f.open(),
    headers = { "x-dohc-app-proof": opened.proof },
    large = "x".repeat(200 * 1024),
    huge = "x".repeat(2 * 1024 * 1024);
  f.backend.request.mockResolvedValue({ result: null, revision: 1, replayed: false });
  const bulk = await f.post("/backend", { ...invoke, input: { large } }, headers);
  expect(bulk.status).toBe(200);
  expect(f.backend.request).toHaveBeenLastCalledWith(
    publicationId,
    "invoke",
    expect.objectContaining({ input: { large } }),
    expect.any(AbortSignal),
    false,
  );
  const attempt = await f.post(
    "/backend",
    { id: "attempt", op: "backend.attempt", operation: "register", request: { large } },
    headers,
  );
  expect(attempt.status).toBe(413);
  f.backend.request.mockResolvedValue({ result: huge, revision: 1, replayed: false });
  expect((await f.post("/backend", invoke, headers)).status).toBe(503);
  const bulkReply = { profile: "bulk", result: huge, revision: 1, replayed: false };
  f.backend.request.mockResolvedValue(bulkReply);
  const result = await f.post("/backend", invoke, headers);
  expect(result.status).toBe(200);
  expect(((await result.json()) as { result: string }).result).toHaveLength(huge.length);
});

it("serves authenticated POST /events long-poll with alias revisions and aborts cleanly on withdrawal", async () => {
  const lifetime = new AbortController(),
    session = new AbortController();
  let authority = 1;
  const revisions: Record<string, number> = { expenses: 2, workouts: 1 };
  const listeners = new Set<() => void>();
  const wakeAll = () => {
    for (const listener of [...listeners]) listener();
  };
  const bytes = Buffer.from("document.getElementById('root').textContent='Live app';");
  const backend = {
    browserPublication: () => ({
      authorityRevision: authority,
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
    assertBrowserPublication: (id: string, expected: number) => {
      if (id !== publicationId || expected !== authority) throw Error("Withdrawn");
    },
    request: vi.fn(async () => ({ result: null, revision: 1, replayed: false })),
    readBrowserFile: vi.fn(async () => ({})),
    datasetRevisions: (id: string, expected: number) => {
      if (id !== publicationId || expected !== authority) throw Error("Withdrawn");
      return { ...revisions };
    },
    subscribeDatasetChanges: (_id: string, _expected: number, onWake: () => void) => {
      listeners.add(onWake);
      return () => listeners.delete(onWake);
    },
  };
  const host = await createLocalAppLaunchHost({ backend, lifetime: lifetime.signal });
  hosts.push(host);
  const managed = await host.launchSession(publicationId, session.signal, { keepAlive: true });
  const origin = new URL(managed.url).origin,
    handoff = new URL(managed.url).hash.slice(1);
  const post = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(origin + path, {
      method: "POST",
      headers: { origin, "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const opened = (await (await post("/session", { handoff })).json()) as { proof: string };
  const headers = { "x-dohc-app-proof": opened.proof };

  expect((await post("/events", { since: {} })).status).toBe(404);
  expect((await post("/events", { since: {}, holdMs: -1 }, headers)).status).toBe(400);
  expect((await post("/events", { since: { BadAlias: 1 } }, headers)).status).toBe(400);

  const initial = await post("/events", { since: {}, holdMs: 0 }, headers);
  expect(initial.status).toBe(200);
  expect(await initial.json()).toEqual({
    changed: [
      { dataset: "expenses", revision: 2 },
      { dataset: "workouts", revision: 1 },
    ],
  });

  const parked = post("/events", { since: { expenses: 2, workouts: 1 }, holdMs: 10_000 }, headers);
  await expect.poll(() => listeners.size).toBe(1);
  revisions.expenses = 3;
  wakeAll();
  const woken = await parked;
  expect(woken.status).toBe(200);
  expect(await woken.json()).toEqual({
    changed: [{ dataset: "expenses", revision: 3 }],
  });
  expect(listeners.size).toBe(0);

  const hold1 = post("/events", { since: { expenses: 3, workouts: 1 }, holdMs: 10_000 }, headers);
  const hold2 = post("/events", { since: { expenses: 3, workouts: 1 }, holdMs: 10_000 }, headers);
  await expect.poll(() => listeners.size).toBe(2);
  expect(
    (await post("/events", { since: { expenses: 3, workouts: 1 }, holdMs: 1000 }, headers)).status,
  ).toBe(429);

  const burst = await Promise.all(
    Array.from({ length: 8 }, (_, index) =>
      post("/backend", { ...invoke, id: `burst-${index}`, readOnly: true }, headers),
    ),
  );
  expect(burst.every((res) => res.status === 200)).toBe(true);

  authority++;
  wakeAll();
  const [r1, r2] = await Promise.all([hold1, hold2]);
  expect(r1.status).toBe(404);
  expect(r2.status).toBe(404);
  expect(managed.ended.aborted).toBe(true);
  expect(managed.ended.reason).toBe("needs-approval");
  expect(listeners.size).toBe(0);
});

it("keeps conservative concurrency and broker limits on server-backed launches", async () => {
  const lifetime = new AbortController(),
    session = new AbortController();
  const bytes = Buffer.from("document.getElementById('root').textContent='Server app';");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = 0;
  const backend = {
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
    request: vi.fn(async () => {
      started++;
      await gate;
      return { result: null, revision: 1, replayed: false };
    }),
    readBrowserFile: vi.fn(async () => ({})),
    localBudget: () => false,
  };
  const host = await createLocalAppLaunchHost({ backend, lifetime: lifetime.signal });
  hosts.push(host);
  const url = await host.launch(publicationId, session.signal);
  const origin = new URL(url).origin,
    handoff = new URL(url).hash.slice(1);
  const html = await (await fetch(origin + "/bootstrap")).text();
  expect(html).not.toContain('"maxPending":12');
  expect(html).toContain('"invokeRequestBytes":2097152,"invokeResultBytes":4198400');
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(origin + path, {
      method: "POST",
      headers: { origin, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const opened = (await (await post("/session", { handoff })).json()) as { proof: string };
  const headers = { "x-dohc-app-proof": opened.proof };
  const held = Array.from({ length: 4 }, (_, index) =>
    post("/backend", { ...invoke, id: `s-${index}`, readOnly: true }, headers),
  );
  await expect.poll(() => started).toBe(4);
  const overflow = await post("/backend", { ...invoke, id: "s-overflow", readOnly: true }, headers);
  expect(overflow.status).toBe(429);
  expect(await overflow.json()).toEqual({
    code: "rate_limited",
    message:
      "Rate limit reached: at most 4 concurrent requests allowed (4 currently in flight). Wait for an active request to finish, then try again.",
  });
  release();
  expect((await Promise.all(held)).every((res) => res.status === 200)).toBe(true);
});

it("returns structured 429 rate-limit limit, unit, usage, and retry timing on token exhaustion", async () => {
  let now = 5_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const lifetime = new AbortController(),
    session = new AbortController();
  const bytes = Buffer.from("document.getElementById('root').textContent='Server app';");
  const backend = {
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
    request: vi.fn(async () => ({ result: null, revision: 1, replayed: false })),
    readBrowserFile: vi.fn(async () => ({})),
    localBudget: () => false,
  };
  const host = await createLocalAppLaunchHost({ backend, lifetime: lifetime.signal });
  hosts.push(host);
  const url = await host.launch(publicationId, session.signal);
  const origin = new URL(url).origin,
    handoff = new URL(url).hash.slice(1);
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(origin + path, {
      method: "POST",
      headers: { origin, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const opened = (await (await post("/session", { handoff })).json()) as { proof: string };
  const headers = { "x-dohc-app-proof": opened.proof };
  for (let i = 0; i < 30; i++) {
    expect(
      (await post("/backend", { ...invoke, id: `tok-${i}`, readOnly: true }, headers)).status,
    ).toBe(200);
  }
  const limited = await post("/backend", { ...invoke, id: "tok-over", readOnly: true }, headers);
  expect(limited.status).toBe(429);
  expect(limited.headers.get("retry-after")).toBe("2");
  expect(await limited.json()).toEqual({
    code: "rate_limited",
    message:
      "Rate limit reached: 30 of 30 requests used in the 60 s burst window (refills 1 request every 2 s). Try again in 2 s.",
    retryAfterMs: 2000,
  });
  const file = {
    op: "backend.file",
    fileId: "file_0123456789abcdef",
    operation: "photo",
    input: {},
  };
  for (let i = 0; i < 120; i++)
    expect((await post("/file", { ...file, id: `file-${i}` }, headers)).status).not.toBe(429);
  const filesLimited = await post("/file", { ...file, id: "file-over" }, headers);
  expect(filesLimited.status).toBe(429);
  expect(await filesLimited.json()).toEqual({
    code: "rate_limited",
    message:
      "Rate limit reached: 120 of 120 file reads used in the 30 s burst window (refills 1 file read every 250 ms). Try again in 250 ms.",
    retryAfterMs: 250,
  });
  now += 2000;
  expect(
    (await post("/backend", { ...invoke, id: "tok-after", readOnly: true }, headers)).status,
  ).toBe(200);
});

it("maps LocalAppRateLimitError to 429 JSON, LocalAppConflictError to 409, and request timeouts to 503 unless withdrawn", async () => {
  const f = await fixture();
  const { proof } = await f.open();
  const headers = { origin: f.origin, "x-dohc-app-proof": proof };
  const invoke = {
    id: "req-1",
    op: "backend.invoke",
    operation: "list",
    idempotencyKey: "k-1",
    input: {},
    readOnly: true,
  };
  f.backend.request.mockRejectedValueOnce(new LocalAppRateLimitError("Too busy right now.", 3000));
  const rateLimited = await f.post("/backend", invoke, headers);
  expect(rateLimited.status).toBe(429);
  expect(rateLimited.headers.get("retry-after")).toBe("3");
  expect(await rateLimited.json()).toEqual({
    code: "rate_limited",
    message: "Too busy right now.",
    retryAfterMs: 3000,
  });

  f.backend.request.mockRejectedValueOnce(new LocalAppRateLimitError("Slow down."));
  const noRetryAfter = await f.post("/backend", { ...invoke, id: "req-2" }, headers);
  expect(noRetryAfter.status).toBe(429);
  expect(noRetryAfter.headers.get("retry-after")).toBeNull();
  expect(await noRetryAfter.json()).toEqual({
    code: "rate_limited",
    message: "Slow down.",
  });

  f.backend.request.mockRejectedValueOnce(new LocalAppConflictError("Collection archived."));
  const conflict = await f.post("/backend", { ...invoke, id: "req-3" }, headers);
  expect(conflict.status).toBe(409);

  const origTimeout = AbortSignal.timeout;
  const timeoutSpy = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation(() => origTimeout.call(AbortSignal, 40));
  try {
    f.backend.request.mockImplementationOnce(
      (_pub, _action, _body, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    const timedOut = await f.post("/backend", { ...invoke, id: "req-4" }, headers);
    expect(timedOut.status).toBe(503);

    f.backend.request.mockImplementationOnce(
      (_pub, _action, _body, signal) =>
        new Promise((_resolve, reject) => {
          f.share();
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    const withdrawnTimeout = await f.post("/backend", { ...invoke, id: "req-5" }, headers);
    expect(withdrawnTimeout.status).toBe(404);
  } finally {
    timeoutSpy.mockRestore();
  }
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
