import { expect, it, vi } from "vitest";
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

it("takes file reads only on the file route and nothing else there", async () => {
  const relay = vi.fn(async () => Response.json({}));
  const open = new AbortController().signal;
  for (const [body, fileRoute] of [
    [readFile, false],
    [invoke, true],
    [upload, true],
  ] as const) {
    expect((await forward(body, relay, "application/json", open, false, fileRoute)).status).toBe(
      400,
    );
    expect((await forward(body, relay, "application/json", open, true, fileRoute)).status).toBe(
      404,
    );
  }
  expect(relay).not.toHaveBeenCalled();
});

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

it("accepts a receipt only for resume, without any submitted answers", async () => {
  const receipt = { attempt: null, committedToken: "r".repeat(43) };
  for (const [action, result] of [
    ["get", receipt],
    ["resume", { ...receipt, input: "private" }],
    ["resume", { ...receipt, committedToken: "not a token" }],
    [
      "resume",
      {
        ...receipt,
        attempt: { token: "x".repeat(43), idempotencyKey: "q", input: { values: {} } },
      },
    ],
  ] as const) {
    for (const link of [false, true]) {
      const response = await forward(
        { id: "one", op: "backend.attempt", operation: "register", request: { action } },
        async () => Response.json(result),
        "application/json",
        new AbortController().signal,
        link,
      );
      expect(response.status).toBe(link ? 404 : 503);
      expect(await response.text()).not.toContain("private");
    }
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

it("streams an upload's bytes to the relay as they arrive, with its metadata in a header", async () => {
  const body = halfSent();
  const response = await forward(
    { ...upload, bytes: body.bytes, byteLength: 4 },
    async (request) => {
      expect(request.url).toBe(
        `https://relay.example.org/sync/link/app-publications/${"a".repeat(64)}/backend/upload`,
      );
      expect(Object.fromEntries(request.headers)).toEqual({
        authorization: "LinkCapability server-cap",
        "content-type": "application/octet-stream",
        "x-dohc-link-profile-secret": "server-profile",
        "x-dohc-app-meta": encodeURIComponent(
          JSON.stringify({
            authorityRevision: 7,
            idempotencyKey: "upload-1",
            name: file.name,
            contentType: file.contentType,
            byteLength: 4,
          }),
        ),
      });
      // The relay has the request before the sender's last bytes exist.
      body.finish();
      expect(Buffer.from(await request.arrayBuffer())).toEqual(Buffer.from("%PDF"));
      return Response.json({ file, replayed: false });
    },
  );
  expect(await response.json()).toEqual({ file, replayed: false });
  const relay = vi.fn(async () => Response.json({ file, replayed: false }));
  const open = new AbortController().signal;
  const over = { ...upload, byteLength: 100 * 1024 * 1024 + 1 };
  const refused = await forward(over, relay, "application/json", open, false);
  expect(refused.status).toBe(413);
  expect((await refused.json()).error).toBe(
    "Attachment upload exceeded its limit of 104857600 bytes. It used 104857601 bytes.",
  );
  expect(relay).not.toHaveBeenCalled();
  const large = { ...upload, byteLength: 20 * 1024 * 1024 + 1 };
  expect((await forward(large, relay, "application/json", open, false)).status).toBe(200);
  expect(relay).toHaveBeenCalledOnce();
});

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

it("rejects malformed envelopes and prototype-bearing operation results", async () => {
  for (const value of [
    { result: null, revision: 1, replayed: false, capability: "secret" },
    { result: {}, revision: -1, replayed: false },
    { result: {}, revision: 1, replayed: "false" },
    { result: JSON.parse('{"constructor":"bad"}'), revision: 1, replayed: false },
  ])
    expect((await forward(invoke, async () => Response.json(value))).status).toBe(404);
  expect(
    (await forward(upload, async () => Response.json({ file, replayed: false, caller: "owner" })))
      .status,
  ).toBe(404);
  expect(
    (
      await forward(upload, async () =>
        Response.json({ file: { ...file, path: "private" }, replayed: false }),
      )
    ).status,
  ).toBe(404);
});

it("passes only bounded typed app refusals while discarding private or malformed error details", async () => {
  const refusal = { code: "capacity_full", message: "This session is full." };
  const response = await forward(invoke, async () => Response.json(refusal, { status: 409 }));
  expect(response.status).toBe(200);
  expect(response.headers.get("x-dohc-app-refusal")).toBe("1");
  expect(await response.json()).toEqual(refusal);
  const forged = await forward(invoke, async () =>
    Response.json(refusal, { headers: { "x-dohc-app-refusal": "1" } }),
  );
  expect(forged.headers.get("x-dohc-app-refusal")).toBeNull();
  for (const invalid of [
    { ...refusal, stack: "private" },
    { code: "private\n", message: "bad" },
    { code: "full", message: "x".repeat(1025) },
    { error: "private" },
  ]) {
    const hidden = await forward(invoke, async () => Response.json(invalid, { status: 409 }));
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toEqual({ ok: false, error: "not found" });
  }
  expect(
    (
      await forward(invoke, async () =>
        Response.json({ code: "full", message: "x".repeat(9000) }, { status: 409 }),
      )
    ).status,
  ).toBe(404);
  const controller = new AbortController();
  const stale = await forward(
    invoke,
    async () => {
      controller.abort();
      return Response.json(refusal, { status: 409 });
    },
    "application/json",
    controller.signal,
  );
  expect(stale.status).toBe(404);
});
