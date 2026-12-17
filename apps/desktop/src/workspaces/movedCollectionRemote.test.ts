import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { MOVED_COLLECTION_SIGN_IN, movedCollectionRemote } from "./movedCollectionRemote";
import { relayFetchWithTimeout } from "./sharedChannels";

const DATASET_ID = "00000000-0000-4000-8000-000000000001";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});
async function serve(answer: (url: string) => { status: number; headers: Record<string, string> }) {
  const asked: Array<{ url: string; headers: IncomingHttpHeaders }> = [];
  const server = createServer((request, response) => {
    asked.push({ url: request.url ?? "", headers: request.headers });
    const { status, headers } = answer(request.url ?? "");
    response.writeHead(status, { "content-type": "application/json", ...headers });
    response.end(status === 200 ? JSON.stringify({ deleted: true }) : "");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing server address");
  return { origin: `http://127.0.0.1:${address.port}`, asked };
}

// The relay JSON read main uses, without the label rewrite: the signed-in
// session's token to the relay, and the answer's body.
const fetchRelay = relayFetchWithTimeout(5000);
async function relayJson(
  credentials: { relayUrl?: string; token: string },
  path: string,
  init: RequestInit,
) {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${credentials.token}`);
  const response = await fetchRelay(`${credentials.relayUrl}${path}`, { ...init, headers });
  if (!response.ok) throw new Error(`The relay answered ${response.status}.`);
  return response.json();
}

function reach(relayUrl: string, targetOrigin = relayUrl) {
  const signal = new AbortController().signal;
  return movedCollectionRemote({
    workspaceId: "w",
    targetOrigin,
    session: Promise.resolve({
      credentials: {
        serverUrl: relayUrl,
        relayUrl,
        email: "owner@example.test",
        userId: "owner",
        token: "owner-token",
      },
      credentialGeneration: 1,
    }),
    signal,
    assertCurrent: () => signal.throwIfAborted(),
    currentCredentialGeneration: () => 1,
    relayJson,
  });
}

describe("a moved Collection's server", () => {
  it("is read at the origin it moved to", async () => {
    const host = await serve(() => ({ status: 200, headers: {} }));
    const { data } = await reach(host.origin);
    await expect(data.deletionStatus!({ datasetId: DATASET_ID })).resolves.toEqual({
      deleted: true,
    });
    expect(host.asked.map(({ url }) => url)).toEqual([
      `/sync/w/datasets/${DATASET_ID}/deletion-status`,
    ]);
  });

  it("refuses an answer that redirects to another server", async () => {
    const elsewhere = await serve(() => ({ status: 200, headers: {} }));
    const host = await serve((url) => ({
      status: 302,
      headers: { location: `${elsewhere.origin}${url}` },
    }));
    const { data } = await reach(host.origin);
    await expect(data.deletionStatus!({ datasetId: DATASET_ID })).rejects.toThrow();
    expect(host.asked).toHaveLength(1);
    expect(elsewhere.asked).toEqual([]);
  });

  it("asks someone signed in to another server to sign in to this one", async () => {
    const host = await serve(() => ({ status: 200, headers: {} }));
    const other = await serve(() => ({ status: 200, headers: {} }));
    await expect(reach(other.origin, host.origin)).rejects.toThrow(MOVED_COLLECTION_SIGN_IN);
    expect([...host.asked, ...other.asked]).toEqual([]);
  });
});
