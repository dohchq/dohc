import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { JournalExportRecord } from "@dohc/app-backend-runtime/journal";
import { createRemoteDatasetReplicaSource, DatasetCopyRefusedError } from "./remoteDatasetReplica";

const datasetId = "00000000-0000-4000-8000-000000000001";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
function fixture() {
  const head = {
    workspaceId: "w",
    datasetId,
    hostEpoch: "epoch",
    approvedRevisionHash: "a".repeat(64),
    revision: 0,
    digest: "",
  };
  const checkpoint: Extract<JournalExportRecord, { kind: "checkpoint" }> = {
    kind: "checkpoint",
    cursor: head,
    previous: null,
    source: "source",
    schemaSql: "schema",
    definitionJson: "{}",
    capacityBytes: 4096,
    byteLength: 100,
    sha256: "b".repeat(64),
  };
  head.digest = hash(
    JSON.stringify([
      "dohc-dataset-checkpoint-v1",
      "w",
      datasetId,
      "epoch",
      head.approvedRevisionHash,
      0,
      null,
      checkpoint.sha256,
      hash("source"),
      hash("schema"),
      hash("{}"),
      4096,
    ]),
  );
  const controller = new AbortController(),
    credentials = {
      serverUrl: "https://account",
      relayUrl: "https://relay",
      token: "token",
      userId: "owner",
      email: "owner@example.test",
    };
  let generation = 1;
  const relayResponse = vi.fn(
    async (_credentials: typeof credentials, path: string, _init: RequestInit) =>
      path.endsWith("/blob")
        ? new Response(new Uint8Array([1, 2, 3]))
        : Response.json(
            path.endsWith("/capture")
              ? { head, checkpoint }
              : { through: head, after: head, records: [] },
          ),
  );
  const options = {
    workspaceId: "w",
    datasetId,
    origin: "https://relay",
    credentials,
    relayResponse,
    signal: controller.signal,
    credentialGeneration: 1,
    currentCredentialGeneration: () => generation,
    assertCurrent() {},
  };
  return {
    head,
    checkpoint,
    options,
    source: createRemoteDatasetReplicaSource(options),
    relayResponse,
    controller,
    switchOwner: () => {
      generation++;
    },
  };
}
it("reports a refusal only for the relay's own answer, not on a session to renew or a front's answer", async () => {
  const f = fixture();
  const relay = (status: number, code: string) =>
    Response.json({ ok: false, error: code, code }, { status });
  for (const answer of [
    // An expired session: the person signs in again and keeps the copy.
    relay(401, "unauthorized"),
    relay(403, "sign_in_again"),
    // Tailscale Serve with no route, a proxy, a captive portal.
    new Response("404 page not found", { status: 404, headers: { "content-type": "text/plain" } }),
    new Response("<html>Sign in to this network</html>", {
      status: 403,
      headers: { "content-type": "text/html" },
    }),
    new Response(null, { status: 401 }),
    Response.json({ message: "Forbidden" }, { status: 403 }),
    Response.json({ ok: false, code: "Forbidden" }, { status: 403 }),
  ]) {
    f.relayResponse.mockResolvedValueOnce(answer);
    await expect(f.source.capture()).rejects.not.toBeInstanceOf(DatasetCopyRefusedError);
  }
  for (const answer of [relay(403, "share_op_rejected"), relay(404, "not_found")]) {
    f.relayResponse.mockResolvedValueOnce(answer);
    await expect(f.source.capture()).rejects.toBeInstanceOf(DatasetCopyRefusedError);
  }
  // It can be asked again: a server put back in order answers.
  expect(await f.source.capture()).toMatchObject({ head: f.head });
});
it.each([429, 503])(
  "retries a chunk refused with %s once and cancels a waiting read",
  async (status) => {
    const f = fixture();
    const chunk = { record: f.checkpoint, offset: 0, length: 3 };
    f.relayResponse.mockResolvedValueOnce(new Response(null, { status }));
    expect(await f.source.blob(chunk)).toEqual(new Uint8Array([1, 2, 3]));
    expect(f.relayResponse).toHaveBeenCalledTimes(2);

    const waiting = Promise.withResolvers<void>();
    f.relayResponse.mockResolvedValueOnce(
      new Response(new ReadableStream({ cancel: () => waiting.resolve() }), { status }),
    );
    const pending = expect(f.source.blob(chunk)).rejects.toMatchObject({ name: "AbortError" });
    await waiting.promise;
    f.controller.abort();
    await pending;
    expect(f.relayResponse).toHaveBeenCalledTimes(3);
  },
);
it("rejects cursor substitution and oversized bodies", async () => {
  const f = fixture();
  f.relayResponse.mockResolvedValueOnce(
    Response.json({ through: { ...f.head, revision: 2 }, after: f.head, records: [] }),
  );
  await expect(f.source.page({ through: f.head, after: f.head, limit: 2 })).rejects.toThrow(
    /another Collection history/,
  );
  f.relayResponse.mockResolvedValueOnce(new Response("x".repeat(1024 * 1024 + 1)));
  await expect(f.source.capture()).rejects.toThrow(
    /exceeded its limit of 1048576 bytes.*1048577 bytes/,
  );
  f.relayResponse.mockResolvedValueOnce(new Response(new Uint8Array(4)));
  await expect(f.source.blob({ record: f.checkpoint, offset: 0, length: 3 })).rejects.toThrow(
    /exceeds its limit/,
  );
});
it("rejects another server before sending credentials", () => {
  const f = fixture();
  expect(() => createRemoteDatasetReplicaSource({ ...f.options, origin: "https://other" })).toThrow(
    /Reconnect/,
  );
  expect(f.relayResponse).not.toHaveBeenCalled();
});
