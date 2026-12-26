import type { Server } from "node:http";
import { serveFetchHandler } from "@dohc/service-http";
import {
  appendLog,
  claimWorkspace,
  closeTestStorages,
  moment,
  putBlob,
  testHandler,
  testStorage,
  json as body,
} from "@dohc/sync-relay/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createShareWebApplication } from "./server";

const RELAY_EXCHANGE_KEY = "e2e-share-web-relay-exchange-key";
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeIdleConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    }),
  );
  await closeTestStorages();
});

async function listen(handler: (request: Request) => Promise<Response>): Promise<string> {
  const server = serveFetchHandler({
    handler,
    maxBodyBytes: () => 8192,
    oversized: () => new Response(null, { status: 413 }),
    failure: () => new Response(null, { status: 500 }),
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test server did not bind TCP");
  return `http://127.0.0.1:${address.port}`;
}

describe("share-web e2e-lite", () => {
  it("completes a real viewer-session handoff to a named relay recipient", async () => {
    const relayHandler = testHandler(await testStorage(), {
      nowMs: Date.now,
      lookupUserEmail: (userId) => `${userId}@example.test`,
      newShareId: () => "share-e2e",
      linkKey: "e2e-link-key-with-at-least-thirty-two-bytes",
      shareWebOrigin: "https://share.example.test",
      relayExchangeKey: RELAY_EXCHANGE_KEY,
    });
    const relayUrl = await listen(relayHandler);

    const ownerHeaders = {
      authorization: "Bearer user:owner",
      "content-type": "application/json",
    };
    const relay = (request: Request) => {
      const { pathname, search } = new URL(request.url);
      return fetch(relayUrl + pathname + search, request);
    };
    await claimWorkspace(relay, "owner", "workspace-e2e");
    const markdown = "# Accountless view\n\nRead through share-web.\n";
    const blobSha = await putBlob(relay, "owner", "workspace-e2e", markdown);
    await appendLog(
      relay,
      "owner",
      "workspace-e2e",
      [
        moment("docs/readme.md", markdown, {
          originSeq: 0,
          recordedAtMs: 10_000,
          momentId: "moment-e2e",
          objectId: "object-e2e",
        }),
      ],
      { originId: "origin-e2e" },
    );
    const linkResponse = await fetch(`${relayUrl}/sync/workspace-e2e/shares/links`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({ paths: ["docs"], access: "view" }),
    });
    expect(linkResponse.status).toBe(200);
    const link = await body(linkResponse);

    const publicHosts = new Set<string>();
    const { handle: shareWebHandler } = createShareWebApplication({
      relayUrl,
      publicRelayUrl: relayUrl,
      relayExchangeKey: RELAY_EXCHANGE_KEY,
      publicHosts,
    });
    const shareWebUrl = await listen(shareWebHandler);
    publicHosts.add(new URL(shareWebUrl).host);

    const exchanged = await fetch(`${shareWebUrl}/api/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: new URL(String(link.url)).hash.slice(1) }),
    });
    expect(exchanged.status).toBe(200);
    const session = (await body(exchanged)).session;
    const cookie = exchanged.headers
      .getSetCookie()
      .map((setCookie) => setCookie.split(";", 1)[0]!)
      .find((pair) => pair.startsWith("dohc_share_") && !pair.startsWith("dohc_share_profile_"));
    expect(cookie).toBeDefined();
    const sessionHeaders = {
      cookie: cookie!,
      "x-dohc-link-session": String(session),
    };

    const inventoryBefore = await body(
      await fetch(`${relayUrl}/sync/workspace-e2e/shares/links`, {
        headers: { authorization: "Bearer user:owner" },
      }),
    );
    const linkBefore = (inventoryBefore.links as Array<Record<string, unknown>>).find(
      (candidate) => candidate.grantId === link.grantId,
    );
    expect(linkBefore?.dependents).toEqual([]);
    expect(JSON.stringify(inventoryBefore)).not.toContain("handoff-recipient");

    const handedOff = await fetch(`${shareWebUrl}/api/handoff`, {
      method: "POST",
      headers: sessionHeaders,
    });
    expect(handedOff.status).toBe(200);
    const handoff = await body(handedOff);
    expect(Object.keys(handoff).sort()).toEqual(["code", "expiresAtMs", "ok", "relayUrl"]);
    expect(handoff.ok).toBe(true);
    expect(String(handoff.code)).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(handoff.relayUrl).toBe(relayUrl.replace(/\/$/u, ""));
    expect(Number.isSafeInteger(handoff.expiresAtMs)).toBe(true);
    expect(Number(handoff.expiresAtMs)).toBeGreaterThan(Date.now());

    const redeemed = await fetch(`${relayUrl}/sync/link-redeem`, {
      method: "POST",
      headers: {
        authorization: "Bearer user:handoff-recipient",
        "content-type": "application/json",
      },
      body: JSON.stringify({ code: handoff.code }),
    });
    expect(redeemed.status).toBe(200);
    const namedGrant = await body(redeemed);
    expect(namedGrant).toMatchObject({
      ok: true,
      shareId: link.shareId,
      access: "view",
    });

    const inventoryAfter = await body(
      await fetch(`${relayUrl}/sync/workspace-e2e/shares/links`, {
        headers: { authorization: "Bearer user:owner" },
      }),
    );
    const linkAfter = (inventoryAfter.links as Array<Record<string, unknown>>).find(
      (candidate) => candidate.grantId === link.grantId,
    );
    expect(linkAfter?.dependents).toEqual([
      expect.objectContaining({
        grantId: namedGrant.grantId,
        recipientUserId: "handoff-recipient",
        recipientEmail: "handoff-recipient@example.test",
        access: "view",
      }),
    ]);

    const namedLog = await body(
      await fetch(`${relayUrl}/sync/shares/${String(link.shareId)}/log?since=0&limit=100`, {
        headers: { authorization: "Bearer user:handoff-recipient" },
      }),
    );
    expect(namedLog.ops).toEqual([
      expect.objectContaining({
        opKind: "moment.append",
        payload: expect.objectContaining({ path: "docs/readme.md" }),
      }),
    ]);

    const log = await body(
      await fetch(`${shareWebUrl}/api/view/log?since=0&limit=100&current=true`, {
        headers: sessionHeaders,
      }),
    );
    expect(log.ops).toEqual([
      expect.objectContaining({
        opKind: "file.current",
        payload: expect.objectContaining({
          file: expect.objectContaining({ path: "docs/readme.md", blobSha256: blobSha }),
        }),
      }),
    ]);
    const file = await fetch(`${shareWebUrl}/api/view/blob/${blobSha}`, {
      headers: sessionHeaders,
    });
    expect(file.status).toBe(200);
    expect(file.headers.get("content-disposition")).toBe("attachment");
    expect(file.headers.get("cache-control")).toBe("private, no-cache");
    const blobEtag = file.headers.get("etag")!;
    expect(blobEtag).toBe(`"${blobSha}"`);
    expect(await file.text()).toBe(markdown);

    const meta200 = await fetch(`${shareWebUrl}/api/view/meta`, { headers: sessionHeaders });
    expect(meta200.status).toBe(200);
    expect(meta200.headers.get("cache-control")).toBe("private, no-cache");
    const metaEtag = meta200.headers.get("etag")!;
    expect(metaEtag).toMatch(/^"[0-9a-f]{64}"$/u);

    const current200 = await fetch(`${shareWebUrl}/api/view/current`, { headers: sessionHeaders });
    expect(current200.status).toBe(200);
    expect(current200.headers.get("cache-control")).toBe("private, no-cache");
    const currentEtag = current200.headers.get("etag")!;
    expect(currentEtag).toMatch(/^"[0-9a-f]{64}"$/u);

    for (const [path, etag] of [
      ["/api/view/meta", `W/${metaEtag}`],
      ["/api/view/current", `W/${currentEtag}`],
      [`/api/view/blob/${blobSha}`, blobEtag],
    ] as const) {
      const res304 = await fetch(`${shareWebUrl}${path}`, {
        headers: { ...sessionHeaders, "if-none-match": etag },
      });
      expect(res304.status, `304 ${path}`).toBe(304);
      expect(res304.headers.get("cache-control")).toBe("private, no-cache");
      expect(await res304.text()).toBe("");
    }

    // Revoking the link on relay fails closed with 404 even with matching If-None-Match.
    expect(
      (
        await fetch(`${relayUrl}/sync/shares/${String(link.shareId)}/revoke`, {
          method: "POST",
          headers: ownerHeaders,
          body: JSON.stringify({
            workspaceId: "workspace-e2e",
            grantId: link.grantId,
            expectedDependentGrantIds: [namedGrant.grantId],
          }),
        })
      ).status,
    ).toBe(200);
    for (const [path, etag] of [
      ["/api/view/current", currentEtag],
      [`/api/view/blob/${blobSha}`, blobEtag],
      ["/api/view/meta", metaEtag],
    ] as const) {
      const revoked = await fetch(`${shareWebUrl}${path}`, {
        headers: { ...sessionHeaders, "if-none-match": etag },
      });
      expect(revoked.status, `revoked ${path}`).toBe(404);
    }
  });
});
