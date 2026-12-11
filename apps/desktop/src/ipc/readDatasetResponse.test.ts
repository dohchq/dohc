import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { readDatasetResponse } from "./readDatasetResponse";

it("preserves an operation correction but never confuses an authorization error with one", async () => {
  const signal = new AbortController().signal;
  await expect(
    readDatasetResponse(
      Response.json({ code: "capacity_full", message: "Choose another session." }, { status: 409 }),
      "invoke",
      signal,
    ),
  ).rejects.toMatchObject({
    name: "AppBackendRuntimeError",
    refusal: { code: "capacity_full", message: "Choose another session." },
  });
  const auth = { ok: false, code: "not_found", error: "not found" };
  expect(await readDatasetResponse(Response.json(auth, { status: 404 }), "invoke", signal)).toEqual(
    auth,
  );
});

it("allows artifact bodies without relaxing file, operation or error response limits", async () => {
  const body = JSON.stringify({ bytes: "a".repeat(2 * 1024 * 1024) }),
    signal = new AbortController().signal;
  // A file arrives as its bytes, so a JSON answer to a file read is held to the usual limit.
  await expect(readDatasetResponse(new Response(body), "file", signal)).rejects.toThrow(/limit/);
  expect(await readDatasetResponse(new Response(body), "artifacts", signal)).toEqual(
    JSON.parse(body),
  );
  // A change's response holds its result and the journal for the owner's kept copy, and no more.
  const change = JSON.stringify({ bytes: "a".repeat(3 * 1024 * 1024) });
  await expect(readDatasetResponse(new Response(change), "invoke", signal)).rejects.toThrow(
    /limit/,
  );
  await expect(
    readDatasetResponse(new Response(body, { status: 500 }), "file", signal),
  ).rejects.toThrow(/limit/);
});

it("reads an app's file bytes only when they are the file their header names", async () => {
  const signal = new AbortController().signal;
  const bytes = Buffer.from("%PDF-receipt");
  const file = {
    fileId: "file_0123456789abcdef",
    name: "receipt.pdf",
    contentType: "application/pdf",
    byteLength: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  const answer = (body: Uint8Array, named: unknown = file) =>
    new Response(new Uint8Array(body), {
      headers: {
        "content-type": "application/octet-stream",
        "x-dohc-app-file": encodeURIComponent(JSON.stringify(named)),
      },
    });
  const read = (await readDatasetResponse(answer(bytes), "file", signal)) as {
    file: unknown;
    bytes: Uint8Array;
  };
  expect(read.file).toEqual(file);
  expect(Buffer.from(read.bytes)).toEqual(bytes);
  for (const [response, action] of [
    [answer(Buffer.from("%PDF-receipT")), "file"],
    [answer(bytes.subarray(1)), "file"],
    [answer(bytes, { ...file, byteLength: bytes.byteLength + 1 }), "file"],
    [answer(bytes, { ...file, sha256: "x" }), "file"],
    [answer(bytes), "invoke"],
  ] as const)
    await expect(readDatasetResponse(response, action, signal)).rejects.toThrow(
      "Invalid Collection file response.",
    );
  // More bytes than the header names stop at its length.
  await expect(
    readDatasetResponse(answer(Buffer.concat([bytes, bytes])), "file", signal),
  ).rejects.toThrow();
});
