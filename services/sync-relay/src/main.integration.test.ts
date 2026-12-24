import { LINK_EXCHANGE_BUCKET_CAPACITY } from "./linkSecurity";
import { once } from "node:events";
import { request as httpRequest } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

import {
  relayProcessFixture,
  loopbackListenDenied,
  WORKSPACE_ID,
  USER_ID,
} from "./mainProcessTestSupport";

const {
  tempRoot,
  spawnRelay,
  spawnRunningRelay,
  authHeaders,
  postJson,
  exchangeLink,
  putBytes,
  sha256,
} = relayProcessFixture();

/**
 * Speaks just enough of the Postgres protocol to answer every statement with no rows, except those `drops` cuts off
 * and the settings each new connection checks, which it answers as a database that stores commits safely.
 */
async function emptyPostgres(drops: (sql: string) => boolean): Promise<string> {
  const message = (type: string, body: string | Buffer = "") => {
    const head = Buffer.alloc(5);
    head.write(type);
    head.writeInt32BE(body.length + 4, 1);
    return Buffer.concat([head, Buffer.from(body)]);
  };
  const row = (values: Record<string, string>) => {
    const count = Buffer.alloc(2);
    count.writeInt16BE(Object.keys(values).length);
    const fields = Object.keys(values).map((name) => {
      const type = Buffer.alloc(18);
      type.writeInt32BE(25, 6);
      type.writeInt16BE(-1, 10);
      return Buffer.concat([Buffer.from(`${name}\0`), type]);
    });
    const cells = Object.values(values).map((value) => {
      const size = Buffer.alloc(4);
      size.writeInt32BE(value.length);
      return Buffer.concat([size, Buffer.from(value)]);
    });
    return Buffer.concat([
      message("T", Buffer.concat([count, ...fields])),
      message("D", Buffer.concat([count, ...cells])),
    ]);
  };
  const settings = (sql: string) => {
    if (sql.includes("set_config")) return row({ mode: "on" });
    if (sql.includes("'fsync'")) return row({ mode: "on", fsync: "on", standbys: "" });
    return Buffer.alloc(0);
  };
  const ready = message("Z", "I");
  const server = createServer((socket) => {
    onTestFinished(() => void socket.destroy());
    socket.on("error", () => undefined);
    let pending = Buffer.alloc(0);
    let started = false;
    let parsed = "";
    socket.on("data", (bytes) => {
      pending = Buffer.concat([pending, bytes]);
      for (;;) {
        const offset = started ? 1 : 0;
        if (pending.length < offset + 4) return;
        const size = offset + pending.readInt32BE(offset);
        if (pending.length < size) return;
        const type = started ? String.fromCharCode(pending[0]!) : "";
        const text = pending.toString("utf8", offset + 4, size).split("\0");
        pending = pending.subarray(size);
        if (type === "P") parsed = text[1]!;
        if (!started) socket.write(Buffer.concat([message("R", "\0\0\0\0"), ready]));
        else if (type === "Q" || type === "S") {
          const sql = type === "Q" ? text[0]! : parsed;
          if (drops(sql)) return void socket.destroy();
          socket.write(Buffer.concat([settings(sql), message("C", "SELECT 0\0"), ready]));
        }
        started = true;
      }
    });
  });
  onTestFinished(() => void server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `postgres://test:test@127.0.0.1:${(server.address() as AddressInfo).port}/test`;
}

describe.skipIf(loopbackListenDenied)("sync relay main process", () => {
  it("fails only the request whose database connection breaks", async () => {
    let lookups = 0;
    const postgres = await emptyPostgres((sql) => /from "session"/.test(sql) && ++lookups === 1);
    const relay = await spawnRunningRelay(
      join(await tempRoot("lost-database-connection"), "relay.sqlite"),
      {
        SYNC_RELAY_TEST_AUTH: undefined,
        POSTGRES_URL: postgres,
        BETTER_AUTH_SECRET: "x".repeat(32),
      },
    );
    const read = () =>
      fetch(`${relay.baseUrl}/sync/${WORKSPACE_ID}/log?since=0`, {
        headers: { authorization: "Bearer unknown-session" },
      }).then((response) => [response.status, response.headers.get("retry-after")]);

    // Nobody is let in unchecked, and the caller is told to ask again.
    expect(await read()).toEqual([503, "2"]);
    // The next request gets a new connection, whose empty answer means nobody is signed in.
    expect(await read()).toEqual([401, null]);
    expect(lookups).toBe(2);
    await relay.settleOutput();
    expect(relay.stderr()).toContain("[sync-relay] A database connection failed.");
  });

  // The transport must cap request bodies at the stream. A client streaming
  // an oversized body is cut off mid-upload (413 and/or a destroyed socket)
  // instead of being fully buffered, and the server stays healthy afterwards.
  it("rejects an oversized streamed body before buffering it and stays healthy", async () => {
    const relayRoot = await tempRoot("relay-stream-cap");
    const baseUrl = await spawnRelay(join(relayRoot, "relay.sqlite"));
    const claim = await postJson(baseUrl, "/sync/workspaces", { workspaceId: WORKSPACE_ID });
    expect(claim.status).toBe(200);

    const chunk = Buffer.alloc(1024 * 1024, 7);
    const totalChunks = 48; // 48MB streamed; the cap is ~11MB.
    const outcome = await new Promise<{ status: number | null; sentAll: boolean }>((resolve) => {
      let sent = 0;
      let settled = false;
      const settle = (status: number | null) => {
        if (settled) return;
        settled = true;
        resolve({ status, sentAll: sent >= totalChunks });
      };
      const clientRequest = httpRequest(
        `${baseUrl}/sync/${encodeURIComponent(WORKSPACE_ID)}/blobs/${"0".repeat(64)}`,
        { method: "PUT", headers: { authorization: `Bearer test:${USER_ID}` } },
        (response) => {
          response.resume();
          settle(response.statusCode ?? null);
        },
      );
      clientRequest.on("error", () => settle(null));
      const writeMore = (): void => {
        while (sent < totalChunks) {
          sent += 1;
          const canContinue = clientRequest.write(chunk);
          if (!canContinue) {
            clientRequest.once("drain", writeMore);
            return;
          }
        }
        clientRequest.end();
      };
      writeMore();
    });

    expect(outcome.sentAll).toBe(false);
    if (outcome.status !== null) expect(outcome.status).toBe(413);

    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    // High bytes on purpose. main.ts hand-rolls the node:http<->fetch adapter
    // because the standard one mishandles raw-byte blob traffic, and the only
    // thing that can catch a regression there is reading a blob back over real
    // HTTP and comparing bytes. `Buffer.from("...")` cannot: every byte of an
    // ASCII string survives a text round trip, so a utf8-decoding adapter would
    // look correct.
    const smallBytes = Uint8Array.from([0, 1, 2, 253, 254, 255, 128, 200]);
    const digest = sha256(smallBytes);
    const put = await putBytes(baseUrl, `/sync/${WORKSPACE_ID}/blobs/${digest}`, smallBytes);
    expect(put.status).toBe(200);

    // Byte-for-byte on the way out, which nothing else in this package checks:
    // every other blob GET goes through createSyncRelayHandler in-process and so
    // never touches main.ts's adapter at all.
    const fetched = await fetch(`${baseUrl}/sync/${WORKSPACE_ID}/blobs/${digest}`, {
      headers: authHeaders(),
    });
    expect(fetched.status).toBe(200);
    expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(smallBytes);

    // And the same layer must still refuse an unauthenticated read: main.ts
    // decides which paths bypass the relay handler, so an in-process suite
    // cannot see a wiring regression here.
    const anonymous = await fetch(`${baseUrl}/sync/${WORKSPACE_ID}/log?since=0`);
    expect(anonymous.status).toBe(401);
  });

  it("caps link exchanges at 4096 bytes before buffering the route body", async () => {
    const relayRoot = await tempRoot("link-exchange-cap");
    const baseUrl = await spawnRelay(join(relayRoot, "relay.sqlite"), {
      DOHC_RELAY_LINK_KEY: "integration-link-key-with-at-least-thirty-two-bytes",
      DOHC_RELAY_EXCHANGE_KEY: "integration-relay-exchange-key-at-least-32",
    });

    const workspaceId = "workspace-link-exchange-cap";
    expect((await postJson(baseUrl, "/sync/workspaces", { workspaceId })).status).toBe(200);
    const shareResponse = await postJson(baseUrl, `/sync/${workspaceId}/shares`, {
      recipientUserId: "link-recipient",
      paths: ["docs"],
      access: "view",
    });
    expect(shareResponse.status).toBe(200);
    const share = (await shareResponse.json()) as { shareId: string };
    const linkResponse = await postJson(
      baseUrl,
      `/sync/${workspaceId}/shares/${share.shareId}/links`,
      { access: "view" },
    );
    expect(linkResponse.status).toBe(200);
    const link = (await linkResponse.json()) as { url: string };
    const linkSecret = new URL(link.url).hash.slice(1);

    const missing = await fetch(`${baseUrl}/sync/link-exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: "g".repeat(43) }),
    });
    expect(missing.status).toBe(404);
    const missingBody = await missing.text();

    const missingWorkloadIdentity = await fetch(`${baseUrl}/sync/link-exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: linkSecret }),
    });
    expect(missingWorkloadIdentity.status).toBe(404);
    expect(await missingWorkloadIdentity.text()).toBe(missingBody);

    const emptyPaddingBody = JSON.stringify({ secret: linkSecret, padding: "" });
    const oversizedBody = JSON.stringify({
      secret: linkSecret,
      padding: "x".repeat(4097 - Buffer.byteLength(emptyPaddingBody)),
    });
    expect(Buffer.byteLength(oversizedBody)).toBe(4097);
    const oversized = await fetch(`${baseUrl}/sync/link-exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: oversizedBody,
    });
    expect(oversized.status).toBe(404);
    expect(await oversized.text()).toBe(missingBody);

    const small = await fetch(`${baseUrl}/sync/link-exchange`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dohc-relay-exchange-key": "integration-relay-exchange-key-at-least-32",
      },
      body: JSON.stringify({ secret: linkSecret }),
    });
    expect(small.status).toBe(200);
  });

  it("keeps keyed forwarded client addresses in separate exchange buckets", async () => {
    const relayRoot = await tempRoot("keyed-exchange-buckets");
    const relayExchangeKey = "integration-relay-exchange-key-at-least-32";
    const baseUrl = await spawnRelay(join(relayRoot, "relay.sqlite"), {
      DOHC_RELAY_LINK_KEY: "integration-link-key-with-at-least-thirty-two-bytes",
      DOHC_RELAY_EXCHANGE_KEY: relayExchangeKey,
    });

    const secret = "z".repeat(43);
    const firstClientStatuses = await Promise.all(
      Array.from(
        { length: LINK_EXCHANGE_BUCKET_CAPACITY + 1 },
        async () => (await exchangeLink(baseUrl, secret, "198.51.100.10", relayExchangeKey)).status,
      ),
    );

    // Prove the first address's bucket is exhausted within one batch before
    // asserting the second address succeeds — otherwise one larger shared
    // bucket passes.
    const secondClient = await exchangeLink(baseUrl, secret, "198.51.100.11", relayExchangeKey);
    expect({
      firstClientStatuses: [...firstClientStatuses].sort(
        (left: number, right: number) => left - right,
      ),
      secondClientStatus: secondClient.status,
    }).toEqual({
      firstClientStatuses: [
        ...Array.from({ length: LINK_EXCHANGE_BUCKET_CAPACITY }, () => 404),
        429,
      ],
      secondClientStatus: 404,
    });
  });

  it("emits a canonical public URL without writing its bearer to process output", async () => {
    const relayRoot = await tempRoot("share-web-origin-url");
    const relay = await spawnRunningRelay(join(relayRoot, "relay.sqlite"), {
      DOHC_RELAY_LINK_KEY: "integration-link-key-with-at-least-thirty-two-bytes",
      DOHC_RELAY_SHARE_WEB_ORIGIN: "http://127.0.0.1:48123/",
    });

    const workspaceId = "workspace-canonical-share-url";
    expect((await postJson(relay.baseUrl, "/sync/workspaces", { workspaceId })).status).toBe(200);
    const response = await postJson(relay.baseUrl, `/sync/${workspaceId}/shares/links`, {
      paths: ["docs"],
      access: "view",
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("secret");
    expect(body.url).toMatch(/^http:\/\/127\.0\.0\.1:48123\/s\/#[-A-Za-z0-9_]{43}$/u);
    const completeUrl = String(body.url);
    const fragment = new URL(completeUrl).hash.slice(1);
    const outputBarrierMarker = await relay.settleOutput();
    expect(relay.stdout()).toContain(outputBarrierMarker);
    expect(relay.stderr()).toContain(outputBarrierMarker);
    expect(relay.stdout()).not.toContain(completeUrl);
    expect(relay.stdout()).not.toContain(fragment);
    expect(relay.stderr()).not.toContain(completeUrl);
    expect(relay.stderr()).not.toContain(fragment);
  });
});
