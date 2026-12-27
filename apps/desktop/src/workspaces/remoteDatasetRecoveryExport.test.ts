import { expect, it, vi } from "vitest";
import { createRelayShareResponses } from "./relayShareResponses";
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
function exportResponse(url: string) {
  const response = new Response(bytes, {
    headers: {
      "content-type": "application/octet-stream",
      "x-dohc-dataset-export-bytes": String(bytes.byteLength),
      "x-dohc-dataset-manifest-sha256": sha,
    },
  });
  return Object.defineProperty(response, "url", { value: url });
}
const options = (relayUrl = credentials.relayUrl) => {
  const controller = new AbortController();
  const relay = createRelayShareResponses({
    fetch: async (url) => exportResponse(String(url)),
    sessionEnded: () => false,
    unauthorized: async () => false,
  });
  const relayResponse = vi.fn(relay.response);
  return {
    relayResponse,
    options: {
      workspaceId: "w",
      datasetId: "00000000-0000-4000-8000-000000000001",
      origin: "https://relay",
      credentials: { ...credentials, relayUrl },
      credentialGeneration: 1,
      currentCredentialGeneration: () => 1,
      signal: controller.signal,
      assertCurrent() {},
      relayResponse,
    },
  };
};
it.each(["https://relay", "https://relay/collections/"])(
  "pins credentials and bounds a valid stream from %s",
  async (relayUrl) => {
    const f = options(relayUrl),
      opened = await openRemoteDatasetRecoveryExport(f.options),
      parts = [];
    for await (const chunk of opened.stream) parts.push(chunk);
    expect(Buffer.concat(parts)).toEqual(Buffer.from(bytes));
    expect(f.relayResponse).toHaveBeenCalledWith(
      f.options.credentials,
      "/sync/w/datasets/00000000-0000-4000-8000-000000000001/export",
      expect.objectContaining({
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        headers: expect.objectContaining({ "x-dohc-recovery-attribution": "1" }),
      }),
    );
    await opened.dispose();
  },
);
it("rejects an export that omits the configured relay path", async () => {
  const f = options("https://relay/collections/");
  f.relayResponse.mockResolvedValueOnce(
    exportResponse(`https://relay/sync/w/datasets/${f.options.datasetId}/export`),
  );
  await expect(openRemoteDatasetRecoveryExport(f.options)).rejects.toThrow(
    /another Collection export/,
  );
});
it.each([
  [
    "declared size too large",
    new Response(bytes, {
      headers: {
        "content-type": "application/octet-stream",
        "x-dohc-dataset-export-bytes": String(1026 * 1024 * 1024 + 1),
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
