import { afterEach, expect, it, vi } from "vitest";
import { openRemoteDatasetRecoveryExport } from "./remoteDatasetRecoveryExport";

const credentials = {
  serverUrl: "https://account",
  relayUrl: "https://relay",
  token: "token",
  userId: "owner",
  email: "owner@example.test",
};
const sha = "a".repeat(64),
  bytes = Uint8Array.from([1, 2, 3, 4]);
const options = () => {
  const controller = new AbortController(),
    relayResponse = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(bytes);
              c.close();
            },
          }),
          {
            headers: {
              "content-type": "application/octet-stream",
              "x-dohc-dataset-export-bytes": String(bytes.byteLength),
              "x-dohc-dataset-manifest-sha256": sha,
            },
          },
        ),
    );
  return {
    controller,
    relayResponse,
    options: {
      workspaceId: "w",
      datasetId: "00000000-0000-4000-8000-000000000001",
      origin: "https://relay",
      credentials,
      credentialGeneration: 1,
      currentCredentialGeneration: () => 1,
      signal: controller.signal,
      assertCurrent() {},
      maxBytes: 1024,
      relayResponse,
    },
  };
};
afterEach(() => vi.restoreAllMocks());
it("pins credentials and bounds a valid stream", async () => {
  const f = options(),
    opened = await openRemoteDatasetRecoveryExport(f.options),
    parts = [];
  for await (const chunk of opened.stream) parts.push(chunk);
  expect(Buffer.concat(parts)).toEqual(Buffer.from(bytes));
  expect(f.relayResponse).toHaveBeenCalledWith(
    credentials,
    "/sync/w/datasets/00000000-0000-4000-8000-000000000001/export",
    expect.objectContaining({
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      headers: expect.objectContaining({ "x-dohc-recovery-attribution": "1" }),
    }),
  );
  await opened.dispose();
});
it.each([
  [
    "wrong content type",
    new Response(bytes, {
      headers: {
        "content-type": "text/plain",
        "x-dohc-dataset-export-bytes": "4",
        "x-dohc-dataset-manifest-sha256": sha,
      },
    }),
    /invalid recovery/,
  ],
  [
    "declared size too large",
    new Response(bytes, {
      headers: {
        "content-type": "application/octet-stream",
        "x-dohc-dataset-export-bytes": "2048",
        "x-dohc-dataset-manifest-sha256": sha,
      },
    }),
    /invalid size/,
  ],
  [
    "truncated",
    new Response(bytes, {
      headers: {
        "content-type": "application/octet-stream",
        "x-dohc-dataset-export-bytes": "5",
        "x-dohc-dataset-manifest-sha256": sha,
      },
    }),
    /interrupted/,
  ],
] as const)("rejects %s", async (_name, response, expected) => {
  const f = options();
  f.relayResponse.mockResolvedValue(response);
  await expect(
    (async () => {
      const opened = await openRemoteDatasetRecoveryExport(f.options);
      for await (const _chunk of opened.stream) {
      }
    })(),
  ).rejects.toThrow(expected);
});
it("rejects a different server before making a request", async () => {
  const f = options();
  await expect(
    openRemoteDatasetRecoveryExport({ ...f.options, origin: "https://other" }),
  ).rejects.toThrow(/Reconnect/);
  expect(f.relayResponse).not.toHaveBeenCalled();
});
it("rejects oversized transport chunks and excess total bytes", async () => {
  for (const [size, declared] of [
    [1024 * 1024 + 6, 1024 * 1024 + 6],
    [5, 4],
  ]) {
    const f = options();
    f.relayResponse.mockResolvedValue(
      new Response(new Uint8Array(size!), {
        headers: {
          "content-type": "application/octet-stream",
          "x-dohc-dataset-export-bytes": String(declared),
          "x-dohc-dataset-manifest-sha256": sha,
        },
      }),
    );
    const opened = await openRemoteDatasetRecoveryExport({
      ...f.options,
      maxBytes: 2 * 1024 * 1024,
    });
    await expect(
      (async () => {
        for await (const _chunk of opened.stream) {
        }
      })(),
    ).rejects.toThrow("size limit");
  }
});
