import { describe, expect, it } from "vitest";
import {
  APP_BACKEND_INPUT_BYTES,
  APP_BACKEND_JSON_MAX_DEPTH,
  APP_BACKEND_JSON_MAX_NODES,
  APP_BACKEND_UPLOAD_BYTES,
  parseAppBackendCaller,
  parseAppBackendFile,
  parseAppBackendInvokeRequest,
  parseAppBackendJson,
  parseAppBackendUploadMeta,
  parseAppBackendRefusal,
  type AppBackendCaller,
} from "./appBackend";

it("accepts only bounded safe app refusal fields", () => {
  const refusal = { code: "capacity_full", message: "This session is full." };
  expect(parseAppBackendRefusal(refusal)).toEqual(refusal);
  for (const value of [
    { ...refusal, stack: "private" },
    { ...refusal, code: "full\n" },
    { ...refusal, message: "é".repeat(513) },
    { code: "", message: "" },
  ]) {
    expect(() => parseAppBackendRefusal(value)).toThrow();
  }
  expect(parseAppBackendRefusal({ code: "full", message: "é".repeat(512) }).message).toHaveLength(
    512,
  );
});

const invoke = () => ({
  authorityRevision: 1,
  operation: "register",
  idempotencyKey: "attempt:1",
  input: { attendees: ["Alex"], count: 1 },
});
const upload = () => ({
  authorityRevision: 1,
  idempotencyKey: "upload:1",
  name: "receipt.pdf",
  contentType: "application/pdf",
  byteLength: 4,
});

describe("verified app backend callers", () => {
  const callers: AppBackendCaller[] = [
    { kind: "link", principalId: "participant", grantId: "grant" },
    { kind: "named", userId: "person", grantId: "grant", access: "view", helper: true },
    { kind: "named", userId: "person", grantId: "grant", access: "comment", helper: true },
    { kind: "named", userId: "person", grantId: "grant", access: "edit", helper: false },
    { kind: "named", userId: "person", grantId: "grant", access: "edit", helper: true },
    { kind: "owner", userId: "owner" },
    { kind: "automation", automationId: "collection:Invoices#mark-paid" },
    { kind: "webhook", webhookId: "whk_1" },
  ];

  it("parses verified caller records", () => {
    expect(callers.map((caller) => parseAppBackendCaller(caller))).toEqual(callers);
  });

  it("rejects widened or incomplete caller records", () => {
    for (const caller of [
      { kind: "link", principalId: "participant", grantId: "grant", access: "edit", helper: true },
      { kind: "named", userId: "person", grantId: "grant", access: "owner", helper: true },
      { kind: "named", userId: "person", grantId: "grant", access: "edit" },
      { kind: "owner", userId: "owner", grantId: "grant" },
      { kind: "owner", userId: "" },
      { kind: "automation", automationId: "collection:Invoices#mark-paid", userId: "owner" },
      { kind: "automation", automationId: "collection:Invoices#mark-paid", depth: 1 },
      { kind: "automation", automationId: "" },
      { kind: "webhook", webhookId: "whk_1", userId: "owner" },
      { kind: "webhook", webhookId: "" },
    ]) {
      expect(() => parseAppBackendCaller(caller)).toThrow();
    }
  });
});

describe("bounded app backend JSON and requests", () => {
  it("copies nested JSON and counts its encoded UTF-8 bytes, including escapes", () => {
    const input = { rows: [{ value: "🍎\n é€" }], ключ: null, yes: true };
    const serializedBytes = new TextEncoder().encode(JSON.stringify(input)).byteLength;
    expect(parseAppBackendJson(input, serializedBytes)).toEqual(input);
    expect(() => parseAppBackendJson(input, serializedBytes - 1)).toThrow();
    expect(parseAppBackendUploadMeta({ ...upload(), name: "\ud800".repeat(85) }).name).toBe(
      "\ud800".repeat(85),
    );
    expect(() => parseAppBackendUploadMeta({ ...upload(), name: "\udc00".repeat(86) })).toThrow();
    const request = invoke();
    const result = parseAppBackendInvokeRequest(request);
    expect(result).toEqual(request);
    expect(result.input).not.toBe(request.input);
  });

  it("rejects non-JSON or prototype-bearing payloads", () => {
    for (const input of [
      NaN,
      Infinity,
      1n,
      new Date(),
      () => null,
      JSON.parse('{"__proto__":{"admin":true}}'),
      { nested: { constructor: "bad" } },
      new Array(2),
      Object.assign([1], { extra: true }),
      Object.assign({}, { [Symbol("private")]: true }),
    ]) {
      expect(() => parseAppBackendJson(input)).toThrow();
    }
  });

  it("rejects accessors without invoking them", () => {
    let called = false;
    const payload = Object.defineProperty({}, "input", {
      enumerable: true,
      get() {
        called = true;
        return 1;
      },
    });
    expect(() => parseAppBackendJson(payload)).toThrow();
    const array = Object.defineProperty([0], "0", {
      enumerable: true,
      get() {
        called = true;
        return 1;
      },
    });
    expect(() => parseAppBackendJson(array)).toThrow();
    expect(called).toBe(false);
  });

  it("bounds depth, node count, encoded payload size, and cyclic values", () => {
    let nested: unknown = null;
    for (let index = 0; index <= APP_BACKEND_JSON_MAX_DEPTH; index++) nested = [nested];
    expect(() => parseAppBackendJson(nested)).toThrow();
    expect(() => parseAppBackendJson(Array(APP_BACKEND_JSON_MAX_NODES).fill(0))).toThrow();
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    expect(() => parseAppBackendJson(cyclic)).toThrow();
    expect(() =>
      parseAppBackendInvokeRequest({ ...invoke(), input: "x".repeat(APP_BACKEND_INPUT_BYTES) }),
    ).toThrow();
  });

  it("rejects an authority revision that is not a positive safe integer", () => {
    for (const authorityRevision of [0, 1.1, Infinity, Number.MAX_SAFE_INTEGER + 1, "1"]) {
      expect(() => parseAppBackendInvokeRequest({ ...invoke(), authorityRevision })).toThrow();
      expect(() => parseAppBackendUploadMeta({ ...upload(), authorityRevision })).toThrow();
    }
  });

  it("rejects malformed requests and client-supplied authority", () => {
    for (const patch of [
      { caller: { kind: "owner", userId: "owner" } },
      { dataPath: "private.sqlite" },
      { readOnly: false },
      { operation: "__proto__" },
      { idempotencyKey: "" },
      { idempotencyKey: "x".repeat(129) },
    ]) {
      expect(() => parseAppBackendInvokeRequest({ ...invoke(), ...patch })).toThrow();
    }
  });
});

describe("staged file wire contract", () => {
  it("accepts a nominal MIME type and bounded bytes without claiming to detect content", () => {
    expect(parseAppBackendUploadMeta(upload())).toEqual(upload());
    const byteLength = APP_BACKEND_UPLOAD_BYTES;
    expect(parseAppBackendUploadMeta({ ...upload(), byteLength }).byteLength).toBe(byteLength);
    const file = {
      fileId: "file_0123456789abcdef",
      name: "receipt.pdf",
      contentType: "application/pdf",
      byteLength: 4,
      sha256: "a".repeat(64),
    };
    expect(parseAppBackendFile(file)).toEqual(file);
    expect(() => parseAppBackendFile({ ...file, path: "private/receipt.pdf" })).toThrow();
    expect(() => parseAppBackendFile({ ...file, fileId: "../receipt" })).toThrow();
  });

  it("rejects a declared length that is not a positive safe integer", () => {
    for (const byteLength of [0, 1.5, "4", Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => parseAppBackendUploadMeta({ ...upload(), byteLength })).toThrow();
    }
  });

  it("refuses a declared length over 100 MiB with limit, unit, and actual usage", () => {
    expect(APP_BACKEND_UPLOAD_BYTES).toBe(100 * 1024 * 1024);
    expect(() =>
      parseAppBackendUploadMeta({ ...upload(), byteLength: APP_BACKEND_UPLOAD_BYTES + 1 }),
    ).toThrow("Attachment upload exceeded its limit of 104857600 bytes. It used 104857601 bytes.");
    expect(() =>
      parseAppBackendFile({
        fileId: "file_0123456789abcdef",
        name: "huge.pdf",
        contentType: "application/pdf",
        byteLength: APP_BACKEND_UPLOAD_BYTES + 1,
        sha256: "a".repeat(64),
      }),
    ).toThrow(/104857600 bytes.*104857601 bytes/);
  });

  it("rejects file paths and extra upload authority", () => {
    for (const patch of [
      { name: "../receipt.pdf" },
      { contentType: "image/png\r\nX-Header: true" },
      { contentType: "text/html; charset=utf-8" },
      { path: "receipts/private" },
      { fileId: "caller-chosen-file" },
    ]) {
      expect(() => parseAppBackendUploadMeta({ ...upload(), ...patch })).toThrow();
    }
  });
});
