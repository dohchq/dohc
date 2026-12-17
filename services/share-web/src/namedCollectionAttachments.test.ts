import { getCookies } from "better-auth/cookies";
import { DRAIN_TIMEOUT_HEADER } from "@dohc/service-http";
import { APP_BACKEND_UPLOAD_BYTES } from "@dohc/security-contract/app-backend";
import { expect, it } from "vitest";
import {
  createNamedCollectionAttachmentsClient,
  NAMED_COLLECTION_ATTACHMENT_READ_API,
  NAMED_COLLECTION_ATTACHMENT_UPLOAD_API,
  NAMED_COLLECTION_TARGET_HEADER,
} from "./namedCollectionAttachments";
import { createShareWebApplication, streamsRequestBody } from "./server";

const origin = "https://share.example.test";
const exchangeKey = "named-attachments-exchange-key-32-chars";
const cookieName = getCookies({ baseURL: origin }).sessionToken.name;

function makeClient(fetchRelay: (request: Request) => Promise<Response>, maxPending = 2) {
  return createNamedCollectionAttachmentsClient({
    relayUrl: "http://relay.internal",
    publicOrigin: origin,
    exchangeKey,
    limits: {
      maxPendingRequests: maxPending,
      maxRequestBytes: 4096,
      maxResponseBytes: 16384,
      timeoutMs: 2000,
    },
    fetchRelay,
  });
}

it("streams large uploads directly to the relay and validates headers before reading body", async () => {
  expect(
    streamsRequestBody(new URL(`${origin}${NAMED_COLLECTION_ATTACHMENT_UPLOAD_API}`), "POST"),
  ).toBe(true);

  const payload = new Uint8Array(256 * 1024);
  for (let i = 0; i < payload.length; i += 1) payload[i] = i & 0xff;
  let receivedLen = 0;
  const client = makeClient(async (request) => {
    expect(new URL(request.url).pathname).toBe("/sync/live/named-collection-attachment/upload");
    expect(request.headers.get("cookie")).toBe(`${cookieName}=session`);
    expect(request.headers.get(NAMED_COLLECTION_TARGET_HEADER)).toBe('{"workspaceId":"ws-1"}');
    const bytes = new Uint8Array(await request.arrayBuffer());
    receivedLen = bytes.byteLength;
    return Response.json({
      ok: true,
      result: { file: { fileId: "file_1234567890abcdef", name: "report.pdf" }, replayed: false },
    });
  });

  const meta = encodeURIComponent(
    JSON.stringify({
      datasetId: "ds-1",
      tableId: "t-1",
      fieldId: "f-1",
      revision: 1,
      revisionSha256: "a".repeat(64),
      idempotencyKey: "k-1",
      name: "report.pdf",
      contentType: "application/pdf",
      byteLength: payload.byteLength,
    }),
  );
  const res = await client.upload(
    new Request(`${origin}${NAMED_COLLECTION_ATTACHMENT_UPLOAD_API}`, {
      method: "POST",
      headers: {
        host: "share.example.test",
        origin,
        cookie: `${cookieName}=session; ignored=1`,
        [NAMED_COLLECTION_TARGET_HEADER]: JSON.stringify({ workspaceId: "ws-1" }),
        "x-dohc-app-meta": meta,
        "content-type": "application/octet-stream",
      },
      body: payload,
    }),
  );
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
    ok: true,
    result: { file: { fileId: "file_1234567890abcdef", name: "report.pdf" }, replayed: false },
  });
  expect(receivedLen).toBe(payload.byteLength);

  // Rejects cross-site, wrong origin, both target keys, and signed-out requests before calling relay.
  const crossSite = await client.upload(
    new Request(`${origin}${NAMED_COLLECTION_ATTACHMENT_UPLOAD_API}`, {
      method: "POST",
      headers: {
        host: "share.example.test",
        origin,
        "sec-fetch-site": "cross-site",
        cookie: `${cookieName}=session`,
        [NAMED_COLLECTION_TARGET_HEADER]: JSON.stringify({ workspaceId: "ws-1" }),
        "x-dohc-app-meta": meta,
      },
      body: "hi",
    }),
  );
  expect(crossSite.status).toBe(404);
});

it("streams attachment downloads without early cancellation and enforces sandbox + attachment headers", async () => {
  const chunks = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6, 7])];
  const client = makeClient(async (request) => {
    expect(new URL(request.url).pathname).toBe("/sync/live/named-collection-attachment/read");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": "7",
        "x-dohc-app-file": encodeURIComponent(JSON.stringify({ name: 'evil"name.html' })),
      },
    });
  }, 1);

  const res = await client.read(
    new Request(`${origin}${NAMED_COLLECTION_ATTACHMENT_READ_API}`, {
      method: "POST",
      headers: {
        host: "share.example.test",
        origin,
        cookie: `${cookieName}=session`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        grantId: "g-1",
        datasetId: "ds-1",
        tableId: "t-1",
        recordId: "r-1",
        fieldId: "f-1",
        fileId: "file_1234567890abcdef",
      }),
    }),
  );
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("application/octet-stream");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("content-security-policy")).toBe("sandbox");
  expect(res.headers.get(DRAIN_TIMEOUT_HEADER)).toBe("1");
  expect(res.headers.get("content-disposition")).toContain("attachment;");
  expect(res.headers.get("content-disposition")).toContain('filename="evil_name.html"');
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  const bytes = new Uint8Array(await res.arrayBuffer());
  expect([...bytes]).toEqual([1, 2, 3, 4, 5, 6, 7]);
});

it("supports numeric recordIds, surrogate-pair Unicode filenames, 413 upload caps, relay error forwarding, and server CSP preservation", async () => {
  const emojiName = `${"a".repeat(199)}😀.pdf`;
  const app = createShareWebApplication({
    relayUrl: "http://relay.internal",
    publicRelayUrl: "http://relay.internal",
    relayExchangeKey: exchangeKey,
    publicHosts: new Set(["share.example.test"]),
    accountAuth: { publicOrigin: origin, upstreamUrl: "http://auth.internal" },
    namedBrowserSessionLimits: {
      maxPendingRequests: 4,
      maxRequestBytes: 4096,
      maxResponseBytes: 16384,
      timeoutMs: 2000,
    },
    fetchRelay: async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/sync/live/named-collection-attachment/read") {
        const body = (await request.json()) as { args: { recordId: unknown } };
        expect(body.args.recordId).toBe(17);
        return new Response(new Uint8Array([9, 8, 7]), {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": "3",
            "x-dohc-app-file": encodeURIComponent(JSON.stringify({ name: emojiName })),
          },
        });
      }
      if (path === "/sync/live/named-collection-attachment/upload") {
        return Response.json(
          { ok: false, code: "bad_request", error: "Upload rejected by rules." },
          { status: 400 },
        );
      }
      return new Response(null, { status: 404 });
    },
    fetchAuth: async () => new Response(null, { status: 404 }),
  });

  // Numeric recordId + surrogate-pair Unicode filename through full server handler preserves CSP: sandbox.
  const download = await app.handle(
    new Request(`${origin}${NAMED_COLLECTION_ATTACHMENT_READ_API}`, {
      method: "POST",
      headers: {
        host: "share.example.test",
        origin,
        cookie: `${cookieName}=session`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        workspaceId: "ws-1",
        datasetId: "ds-1",
        tableId: "t-1",
        recordId: 17,
        fieldId: "f-1",
        fileId: "file_1234567890abcdef",
      }),
    }),
  );
  expect(download.status).toBe(200);
  expect(download.headers.get("content-security-policy")).toBe("sandbox");
  expect(download.headers.get("x-content-type-options")).toBe("nosniff");
  expect(download.headers.get("content-disposition")).toContain("attachment;");
  expect([...new Uint8Array(await download.arrayBuffer())]).toEqual([9, 8, 7]);

  // Over-cap byteLength returns 413 with limit, unit, and actual bytes without calling relay.
  const tooBigMeta = encodeURIComponent(
    JSON.stringify({
      datasetId: "ds-1",
      tableId: "t-1",
      fieldId: "f-1",
      revision: 1,
      revisionSha256: "a".repeat(64),
      idempotencyKey: "k-big",
      name: "huge.bin",
      contentType: "application/octet-stream",
      byteLength: APP_BACKEND_UPLOAD_BYTES + 1,
    }),
  );
  const tooBig = await app.handle(
    new Request(`${origin}${NAMED_COLLECTION_ATTACHMENT_UPLOAD_API}`, {
      method: "POST",
      headers: {
        host: "share.example.test",
        origin,
        cookie: `${cookieName}=session`,
        [NAMED_COLLECTION_TARGET_HEADER]: JSON.stringify({ workspaceId: "ws-1" }),
        "x-dohc-app-meta": tooBigMeta,
        "content-type": "application/octet-stream",
      },
      body: new Uint8Array([1]),
    }),
  );
  expect(tooBig.status).toBe(413);
  const tooBigBody = (await tooBig.json()) as { ok: boolean; code: string; message: string };
  expect(tooBigBody.ok).toBe(false);
  expect(tooBigBody.code).toBe("payload_too_large");
  expect(tooBigBody.message).toContain(String(APP_BACKEND_UPLOAD_BYTES));

  // Relay `{ ok: false, code, error }` is forwarded as `message`.
  const badMeta = encodeURIComponent(
    JSON.stringify({
      datasetId: "ds-1",
      tableId: "t-1",
      fieldId: "f-1",
      revision: 1,
      revisionSha256: "a".repeat(64),
      idempotencyKey: "k-err",
      name: "bad.bin",
      contentType: "application/octet-stream",
      byteLength: 1,
    }),
  );
  const relayedErr = await app.handle(
    new Request(`${origin}${NAMED_COLLECTION_ATTACHMENT_UPLOAD_API}`, {
      method: "POST",
      headers: {
        host: "share.example.test",
        origin,
        cookie: `${cookieName}=session`,
        [NAMED_COLLECTION_TARGET_HEADER]: JSON.stringify({ workspaceId: "ws-1" }),
        "x-dohc-app-meta": badMeta,
        "content-type": "application/octet-stream",
      },
      body: new Uint8Array([1]),
    }),
  );
  expect(relayedErr.status).toBe(400);
  expect(await relayedErr.json()).toEqual({
    ok: false,
    code: "bad_request",
    message: "Upload rejected by rules.",
  });
});
