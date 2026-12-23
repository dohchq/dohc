import { expect, it } from "vitest";
import { forwardAppBackend } from "./appBackendProxy";
import { linkRefusalBody } from "@dohc/security-contract/link-refusal";

const invoke = {
  id: "one",
  op: "backend.invoke",
  operation: "register",
  idempotencyKey: "attempt-1",
  input: { quantity: 2 },
};
const file = {
  fileId: "file_0123456789abcdef",
  name: "receipt.pdf",
  contentType: "application/pdf",
  byteLength: 4,
  sha256: "a".repeat(64),
};
const upload = {
  id: "one",
  op: "backend.upload",
  idempotencyKey: "upload-1",
  name: file.name,
  contentType: file.contentType,
  bytes: Buffer.from("%PDF"),
};
const readFile = {
  id: "one",
  op: "backend.file",
  fileId: file.fileId,
  operation: "receipt.read",
  input: { registrationId: "registration-1" },
};

function forward(
  body: unknown,
  fetchRelay: (request: Request) => Promise<Response>,
  contentType = "application/json",
  signal = new AbortController().signal,
  link = true,
  fileRoute = (body as { op?: unknown } | null)?.op === "backend.file",
) {
  const isBinaryUpload =
    contentType === "application/json" &&
    !!body &&
    typeof body === "object" &&
    !Array.isArray(body) &&
    (body as Record<string, unknown>).op === "backend.upload" &&
    "bytes" in body;
  let requestBody: BodyInit;
  const headers: Record<string, string> = {
    "content-type": isBinaryUpload ? "application/octet-stream" : contentType,
    cookie: "app=cookie",
    "x-dohc-app-proof": "proof",
    authorization: "Bearer attacker",
  };
  if (isBinaryUpload) {
    // Like the broker, the sender names the body's length; a stream's is given.
    const { bytes, ...meta } = body as Record<string, unknown> & {
      bytes: Uint8Array | ReadableStream<Uint8Array>;
    };
    const byteLength = bytes instanceof Uint8Array ? bytes.byteLength : undefined;
    headers["x-dohc-app-meta"] = encodeURIComponent(JSON.stringify({ byteLength, ...meta }));
    requestBody = bytes instanceof Uint8Array ? Buffer.from(bytes) : bytes;
  } else {
    requestBody = JSON.stringify(body);
  }
  return forwardAppBackend({
    request: new Request(`https://app.example.net/${fileRoute ? "file" : "backend"}`, {
      method: "POST",
      body: requestBody,
      duplex: "half",
      headers,
    } as RequestInit),
    relayUrl: "https://relay.example.org",
    publicationId: "a".repeat(64),
    authorityRevision: 7,
    ...(link ? { capability: "server-cap", profileSecret: "server-profile" } : {}),
    fileRoute,
    signal,
    fetchRelay,
  });
}

it("forwards to fixed backend routes with launch authority and no browser credentials", async () => {
  for (const [body, action, expected, reply] of [
    [
      { id: "one", op: "backend.attempt", operation: "register", request: { action: "get" } },
      "attempt",
      { authorityRevision: 7, operation: "register", action: "get" },
      { attempt: null },
    ],
    [
      { id: "one", op: "backend.attempt", operation: "register", request: { action: "resume" } },
      "attempt",
      { authorityRevision: 7, operation: "register", action: "resume" },
      { attempt: null, committedToken: "r".repeat(43) },
    ],
    [
      invoke,
      "invoke",
      {
        authorityRevision: 7,
        operation: "register",
        idempotencyKey: "attempt-1",
        input: { quantity: 2 },
      },
      { result: { registrationId: "registration-1" }, revision: 1, replayed: false },
    ],
    [
      { id: "one", op: "backend.external", operation: "count", input: { day: "2026-11-26" } },
      "external",
      { authorityRevision: 7, operation: "count", input: { day: "2026-11-26" } },
      { status: 404, data: { detail: "Not found" } },
    ],
  ] as const) {
    const response = await forward(body, async (request) => {
      expect(request.url).toBe(
        `https://relay.example.org/sync/link/app-publications/${"a".repeat(64)}/backend/${action}`,
      );
      expect(request.method).toBe("POST");
      expect(request.redirect).toBe("manual");
      expect(Object.fromEntries(request.headers)).toEqual({
        authorization: "LinkCapability server-cap",
        "content-type": "application/json",
        "x-dohc-link-profile-secret": "server-profile",
      });
      expect(await request.json()).toEqual(expected);
      return Response.json(reply);
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(reply);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.has("content-disposition")).toBe(false);
  }
});

/** A body that sends "%P" now and "DF" when `finish` runs. */
function halfSent() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const bytes = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      c.enqueue(Buffer.from("%P"));
    },
  });
  return {
    bytes,
    finish() {
      controller.enqueue(Buffer.from("DF"));
      controller.close();
    },
  };
}

it("pipes a file read's bytes from the relay, and refuses bytes that are not the named file", async () => {
  const fileHeaders = (named = file, length = String(named.byteLength)) => ({
    "content-type": "application/octet-stream",
    "content-length": length,
    "x-dohc-app-file": encodeURIComponent(JSON.stringify(named)),
  });
  const body = halfSent();
  const response = await forward(readFile, async (request) => {
    expect(await request.json()).toEqual({
      authorityRevision: 7,
      fileId: file.fileId,
      operation: "receipt.read",
      input: readFile.input,
    });
    return new Response(body.bytes, { headers: fileHeaders() });
  });
  // The answer leaves before the relay's last bytes arrive.
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(JSON.parse(decodeURIComponent(response.headers.get("x-dohc-app-file")!))).toEqual(file);
  body.finish();
  expect(Buffer.from(await response.arrayBuffer())).toEqual(Buffer.from("%PDF"));
  for (const headers of [
    fileHeaders({ ...file, fileId: "file_fedcba9876543210" }),
    fileHeaders(file, "5"),
    { ...fileHeaders(), "content-type": "application/json" },
  ]) {
    let cancelled = false;
    const refused = await forward(
      readFile,
      async () =>
        new Response(new ReadableStream({ cancel: () => void (cancelled = true) }), { headers }),
    );
    expect(refused.status).toBe(404);
    expect(cancelled).toBe(true);
  }
});

it("rejects caller identities, authority revisions, paths, and other extra input before relay access", async () => {
  let calls = 0;
  const relay = async () => {
    calls++;
    return Response.json({ result: null, revision: 1, replayed: false });
  };
  for (const body of [
    { ...invoke, authorityRevision: 99 },
    { ...invoke, caller: { kind: "owner", userId: "owner" } },
    { ...invoke, url: "https://private" },
    { ...invoke, operation: "constructor" },
    { ...invoke, idempotencyKey: "" },
    { ...upload, path: "private/receipt.pdf" },
    { ...upload, fileId: file.fileId },
    { ...upload, name: "../receipt" },
    { ...readFile, idempotencyKey: "extra" },
    { ...readFile, fileId: "../private" },
    { ...readFile, readOnly: false },
    { ...readFile, operation: "__proto__" },
    { ...invoke, op: "collection.create" },
    { ...invoke, id: "one\n" },
  ])
    expect((await forward(body, relay)).status).toBe(404);
  expect((await forward(invoke, relay, "text/plain")).status).toBe(404);
  expect(calls).toBe(0);
});

it("preserves refusals and conflicts while hiding authentication details and server errors", async () => {
  for (const status of [400, 401, 403, 404, 409, 413, 429, 500]) {
    let cancelled = false;
    const response = await forward(
      invoke,
      async () =>
        new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
          { status },
        ),
    );
    expect(response.status).toBe(status >= 500 ? 503 : 404);
    if (status >= 500) expect(await response.json()).toEqual(linkRefusalBody("link_unavailable"));
    expect(cancelled).toBe(true);
  }
  expect(
    (
      await forward(
        invoke,
        async () =>
          new Response(null, { status: 302, headers: { location: "https://elsewhere.example" } }),
      )
    ).status,
  ).toBe(404);
  expect(
    (
      await forward(invoke, async () => {
        throw Error("connection failed");
      })
    ).status,
  ).toBe(404);
});

it("asks the relay for a long page of a read alone", async () => {
  const sent: Array<string | null> = [];
  const ask = (body: object, rows: string) =>
    forwardAppBackend({
      request: new Request("https://app.example.net/backend", {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "content-type": "application/json", "x-dohc-app-page-rows": rows },
      }),
      relayUrl: "https://relay.example.org",
      publicationId: "a".repeat(64),
      authorityRevision: 3,
      capability: "capability",
      profileSecret: "secret",
      fileRoute: false,
      signal: new AbortController().signal,
      fetchRelay: async (request) => {
        sent.push(request.headers.get("x-dohc-app-page-rows"));
        return Response.json({ result: null, revision: 1, replayed: false });
      },
    });
  const read = { ...invoke, readOnly: true };
  for (const rows of ["900", "901", "0", "1e2"]) await ask(read, rows);
  await ask(invoke, "900");
  expect(sent).toEqual(["900", null, null, null, null]);
});

it("carries what changed in a list both ways, for a read that asks", async () => {
  const token = "a".repeat(64);
  const sent: Array<string | null> = [];
  const ask = async (body: object, asked: string, told?: unknown) => {
    const response = await forwardAppBackend({
      request: new Request("https://app.example.net/backend", {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "content-type": "application/json", "x-dohc-app-changes": asked },
      }),
      relayUrl: "https://relay.example.org",
      publicationId: "a".repeat(64),
      authorityRevision: 3,
      capability: "capability",
      profileSecret: "secret",
      fileRoute: false,
      signal: new AbortController().signal,
      fetchRelay: async (request) => {
        sent.push(request.headers.get("x-dohc-app-changes"));
        return Response.json({
          result: { rows: [], nextCursor: null },
          revision: 9,
          replayed: false,
          ...(told === undefined ? {} : { changes: told }),
        });
      },
    });
    return response.ok ? ((await response.json()) as { changes?: unknown }).changes : "refused";
  };
  const read = { ...invoke, readOnly: true };
  expect(await ask(read, "0", { token })).toEqual({ token });
  expect(await ask(read, `8.${token}`, { token, ids: ["a", 2] })).toEqual({
    token,
    ids: ["a", 2],
  });
  // An older relay says nothing.
  expect(await ask(read, "0")).toBeUndefined();
  for (const told of [null, { token: "b" }, { token, ids: [{}] }, { token, rows: [] }])
    expect(await ask(read, "0", told)).toBe("refused");
  sent.length = 0;
  for (const asked of ["1", `x.${token}`, `8.${token}0`, `9999999999999999.${token}`])
    await ask(read, asked);
  expect(await ask(invoke, "0", { token })).toBe("refused");
  expect(sent).toEqual([null, null, null, null, null]);
});
