import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { receivedCanvasApp } from "./receivedCanvasApp";
import type { ShareViewIdentity } from "./registryStore";
import type { LocalAppLaunchSession } from "./localAppLaunch";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const reference = "a".repeat(43);
const base = `/sync/shares/one/apps/${reference}`;
const source = Buffer.from("document.body.textContent='From the approved build'");
const fileBytes = Buffer.from("%PDF");
const file = {
  fileId: "file_0123456789abcdef",
  name: "ticket.pdf",
  contentType: "application/pdf",
  byteLength: fileBytes.length,
  sha256: sha(fileBytes),
};
const invoke = {
  op: "backend.invoke",
  id: "read",
  idempotencyKey: "first-call",
  operation: "read",
  input: {},
};
const launches: LocalAppLaunchSession[] = [];
afterEach(async () => {
  await Promise.all(launches.splice(0).map((session) => session.stop()));
});

function fixture() {
  const credentials = { userId: "ben", relayUrl: "https://relay.example" };
  const view: ShareViewIdentity = {
    shareId: "one",
    granterEmail: null,
    genericChatWritable: false,
    recipientUserId: credentials.userId,
    relayUrl: credentials.relayUrl,
    grantedSelector: { versionId: null, paths: ["canvas-one"], access: "edit" },
  };
  const manifest = {
    publicationId: "b".repeat(64),
    authorityRevision: 2,
    accessRevision: "c".repeat(64),
    files: [
      {
        path: "bundle.js",
        sha256: sha(source),
        byteLength: source.length,
        contentType: "text/javascript; charset=utf-8",
      },
    ],
  };
  const send = vi.fn(async (path: string, init: RequestInit) => {
    if (path === base) return Response.json(manifest);
    if (new Headers(init.headers).get("x-dohc-canvas-revision") !== manifest.accessRevision)
      return new Response(null, { status: 404 });
    if (path === `${base}/blobs/${sha(source)}?authorityRevision=2`) return new Response(source);
    if (path === `${base}/invoke`)
      return Response.json({ result: "ok", revision: 1, replayed: false });
    if (path === `${base}/upload`) return Response.json({ file, replayed: false });
    if (path === `${base}/file`)
      return new Response(fileBytes, {
        headers: {
          "content-type": "application/octet-stream",
          "x-dohc-app-file": encodeURIComponent(JSON.stringify(file)),
        },
      });
    throw Error("Unexpected request");
  });
  const input = {
    reference,
    signal: new AbortController().signal,
    credentials,
    currentView: () => view,
    send,
  };
  const onCrash = vi.fn();
  const onData = vi.fn();
  const launch = async () => {
    const selected = await receivedCanvasApp(input);
    const session = await selected!.launch(onCrash, onData);
    launches.push(session);
    const { origin, hash } = new URL(session.url);
    const post = (route: string, body: unknown, proof?: string) =>
      fetch(origin + route, {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/json",
          ...(proof && { "x-dohc-app-proof": proof }),
        },
        body: JSON.stringify(body),
      });
    const enter = () => post("/session", { handoff: hash.slice(1) });
    return { session, origin, post, enter };
  };
  return { manifest, view, input, send, launch, onCrash, onData };
}

it("rejects another account, relay, ended grant, membership and changed share before reading", async () => {
  const f = fixture();
  for (const patch of [
    { recipientUserId: "other" },
    { relayUrl: "https://another.example" },
    { ended: true },
    {
      grantedSelector: {
        wholeWorkspace: true as const,
        paths: [],
        versionId: null,
        access: "view" as const,
      },
    },
  ]) {
    await expect(
      receivedCanvasApp({ ...f.input, currentView: () => ({ ...f.view, ...patch }) }),
    ).rejects.toThrow();
  }
  expect(f.send).not.toHaveBeenCalled();
  const selected = await receivedCanvasApp(f.input);
  f.view.shareId = "two";
  await expect(selected!.launch(f.onCrash, f.onData)).rejects.toThrow();
  expect(f.send).toHaveBeenCalledOnce();
});

it("rejects a damaged built file and rechecks a selected build at the one-use handoff", async () => {
  const f = fixture();
  const selected = await receivedCanvasApp(f.input);
  f.send.mockResolvedValueOnce(new Response(Buffer.alloc(source.length)));
  await expect(selected!.launch(f.onCrash, f.onData)).rejects.toThrow("digest mismatch");
  const { enter, session } = await f.launch();
  f.manifest.accessRevision = "d".repeat(64);
  expect((await enter()).status).toBe(404);
  // The page has spent its one handoff, so the widget hears now and not at the next 15 s check.
  expect(session.ended.reason).toBe("needs-approval");
});

it("runs a restricted local session with grant-bound query, upload and file, and rechecks resume", async () => {
  const f = fixture();
  const { session, origin, enter, post } = await f.launch();
  const tab = await fetch(origin + "/bootstrap");
  expect(tab.headers.get("content-security-policy")).toContain("connect-src 'self'");
  expect(tab.headers.get("content-security-policy")).not.toContain("https:");
  const html = await tab.text();
  expect(html).toContain("frame.sandbox='allow-scripts allow-forms'");
  expect(tab.headers.get("content-security-policy")).toContain("form-action 'none'");
  expect(html).not.toContain(f.manifest.accessRevision);
  const opened = await enter();
  expect(opened.status).toBe(200);
  const { proof, html: document } = (await opened.json()) as { proof: string; html: string };
  expect(document).toContain("From the approved build");
  expect(document).not.toContain(f.manifest.accessRevision);
  const result = await post("/backend", { ...invoke, readOnly: true }, proof);
  expect(await result.json()).toMatchObject({ result: "ok" });
  expect(JSON.parse(String(f.send.mock.calls.at(-1)![1].body))).toMatchObject({
    authorityRevision: 2,
    readOnly: true,
  });
  const meta = {
    id: "upload",
    op: "backend.upload",
    idempotencyKey: "upload-1",
    name: file.name,
    contentType: file.contentType,
    byteLength: file.byteLength,
  };
  const upload = await fetch(origin + "/backend", {
    method: "POST",
    headers: {
      origin,
      "content-type": "application/octet-stream",
      "x-dohc-app-proof": proof,
      "x-dohc-app-meta": encodeURIComponent(JSON.stringify(meta)),
    },
    body: fileBytes,
  });
  expect(await upload.json()).toEqual({ file, replayed: false });
  const sent = f.send.mock.calls.at(-1)![1];
  expect(Buffer.from(sent.body as Uint8Array)).toEqual(fileBytes);
  expect(JSON.parse(decodeURIComponent(new Headers(sent.headers).get("x-dohc-app-meta")!))).toEqual(
    {
      authorityRevision: 2,
      name: file.name,
      contentType: file.contentType,
      byteLength: 4,
      idempotencyKey: "upload-1",
    },
  );
  const download = await post(
    "/file",
    { id: "file", op: "backend.file", fileId: file.fileId, operation: "receipt.read", input: {} },
    proof,
  );
  expect(await download.text()).toBe("%PDF");
  const calls = f.send.mock.calls.length;
  expect((await post("/backend", { id: "one", op: "collection.list", limit: 1 }, proof)).ok).toBe(
    false,
  );
  expect(f.send).toHaveBeenCalledTimes(calls);
  f.manifest.accessRevision = "d".repeat(64);
  expect((await post("/backend", invoke, proof)).ok).toBe(false);
  expect(session.isAlive()).toBe(true);
  expect((await post("/resume", {}, proof)).status).toBe(404);
  expect(session.ended.reason).toBe("needs-approval");
});

it.each([
  [429, 429],
  [503, 503],
  [502, 503],
  [409, 409],
  [413, 413],
  [403, 404],
  [404, 404],
] as const)(
  "maps relay status %i to %i without sending the relay body to the app",
  async (status, expected) => {
    const f = fixture();
    const { enter, post } = await f.launch();
    const { proof } = (await (await enter()).json()) as { proof: string };
    f.send.mockResolvedValueOnce(
      new Response("private server detail", {
        status,
        headers: { "retry-after": "2" },
      }),
    );
    const response = await post("/backend", invoke, proof);
    expect(response.status).toBe(expected);
    if (status === 429) expect(response.headers.get("retry-after")).toBe("2");
    expect(await response.text()).not.toContain("private server detail");
  },
);

it.each([
  ["read", ["write", "wrote", "read"], undefined],
  ["write", ["write", "wrote"], { dataset: "", revision: 1 }],
  // An older server doesn't say, so the answer is compared and never counted as this app's own.
  [null, ["write", "wrote", "read"], undefined],
])("reports an action the server calls %s", async (operation, kinds, saved) => {
  const f = fixture();
  const { enter, post } = await f.launch();
  const { proof } = (await (await enter()).json()) as { proof: string };
  expect(f.onData.mock.calls).toEqual([
    [{ kind: "files", digest: expect.stringMatching(/^[a-f0-9]{16}$/) }],
  ]);
  f.onData.mockClear();
  f.send.mockResolvedValueOnce(
    Response.json(
      { result: "private answer", revision: 1, replayed: false },
      operation ? { headers: { "x-dohc-app-operation": operation } } : {},
    ),
  );
  expect((await post("/backend", invoke, proof)).ok).toBe(true);
  const events = f.onData.mock.calls.map(([event]) => event);
  expect(events.map(({ kind }) => kind)).toEqual(kinds);
  expect(events[1].saved).toEqual(saved);
  expect(JSON.stringify(events)).not.toContain("private answer");
});

it("counts a Collection named and not named as one, once the server took a request without a name", async () => {
  const f = fixture();
  const { enter, post } = await f.launch();
  const { proof } = (await (await enter()).json()) as { proof: string };
  f.onData.mockClear();
  const ask = (kind: string, body: object) => {
    f.send.mockResolvedValueOnce(
      Response.json(
        { result: "ok", revision: 1, replayed: false },
        { headers: { "x-dohc-app-operation": kind } },
      ),
    );
    return post("/backend", body, proof);
  };
  const { dataset: _, ...unnamed } = invoke as typeof invoke & { dataset?: string };
  await ask("read", unnamed);
  await ask("write", { ...unnamed, dataset: "trips" });
  const events = f.onData.mock.calls.map(([event]) => event);
  expect(events.find(({ kind }) => kind === "read").dataset).toBe("");
  expect(events.at(-1).saved).toEqual({ dataset: "", revision: 1 });
});

it("keeps a list's correction message distinct from a retryable failure", async () => {
  const f = fixture();
  const { enter, post } = await f.launch();
  const { proof } = (await (await enter()).json()) as { proof: string };
  const refusal = { code: "out_of_stock", message: "Choose a smaller quantity." };
  f.send.mockResolvedValueOnce(Response.json(refusal, { status: 409 }));
  const response = await post("/backend", invoke, proof);
  expect(response.headers.get("x-dohc-app-refusal")).toBe("1");
  expect(await response.json()).toEqual(refusal);
});

it("keeps a write retryable when the connection drops or its answer is cut short", async () => {
  const f = fixture();
  const { enter, post } = await f.launch();
  const { proof } = (await (await enter()).json()) as { proof: string };
  f.send
    .mockRejectedValueOnce(new TypeError("fetch failed"))
    .mockResolvedValueOnce(new Response("{"));
  expect((await post("/backend", invoke, proof)).status).toBe(503);
  expect((await post("/backend", invoke, proof)).status).toBe(503);
  expect((await post("/backend", invoke, proof)).status).toBe(200);
  for (const [, init] of f.send.mock.calls.slice(-3))
    expect(JSON.parse(String(init.body)).idempotencyKey).toBe(invoke.idempotencyKey);
});

it("reports that the app stopped without its error, which can name private data", async () => {
  const f = fixture();
  const { enter, post } = await f.launch();
  const { proof } = (await (await enter()).json()) as { proof: string };
  const crash = { op: "host.crashed", message: "Error: Ana owes 40" };
  expect(await (await post("/host", crash, proof)).json()).toEqual({ recorded: true });
  expect(f.onCrash.mock.calls).toEqual([[]]);
});

it("drops a held response and ends the launch when the signed-in account changes", async () => {
  const f = fixture();
  const { enter, post, session } = await f.launch();
  const { proof } = (await (await enter()).json()) as { proof: string };
  f.send.mockImplementationOnce(async () => {
    f.view.recipientUserId = "cara";
    return Response.json({ result: "ben's answer" });
  });
  const response = await post("/backend", invoke, proof);
  expect(response.ok).toBe(false);
  expect(await response.text()).not.toContain("ben's answer");
  expect(session.isAlive()).toBe(false);
  expect(session.ended.aborted).toBe(true);
});
