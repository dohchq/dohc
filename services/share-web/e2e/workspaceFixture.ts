import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  expect,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
} from "@playwright/test";
import { getCookies } from "better-auth/cookies";
import { UnauthorizedError, type AccountSessionSummary } from "@dohc/workspace-auth/session";
import { openSyncRelayStorage } from "../../sync-relay/src/storage";
import type { StorageContext } from "../../sync-relay/src/storage/context";
import type { RelayDatasetHost } from "../../sync-relay/src/datasetHost";
import type { ServerCopies } from "../../sync-relay/src/serverCopies";
import { createSyncRelayHandler } from "../../sync-relay/src/server";
import { DiscussionActivityHub } from "../../sync-relay/src/discussionActivity";
import { createShareWebApplication } from "../src/server";
import { ensureLocalhostTls } from "../src/testing/device-control/localhostTls.js";

const exchangeKey = "member-workspace-browser-exchange-key-32b";
const accounts = {
  "sam@example.test": { id: "sam", name: "Sam" },
  "ana@example.test": { id: "owner", name: "Ana" },
} as const;
type Email = keyof typeof accounts;

/**
 * Ana's workspace on the real share-web, relay handler and SQLite relay storage, over local HTTPS. Only account
 * identity is a fixture. `owner` calls the relay as Ana's desktop does. `lists` adds a host for data Collections,
 * `serverCopies` the server's own copy of the home, which search runs on.
 */
export async function openWorkspaceFixture(
  browser: Browser,
  workspaceId: string,
  lists?: (storage: StorageContext, directory: string) => Promise<RelayDatasetHost>,
  serverCopies?: () => ServerCopies | undefined,
) {
  const tls = await ensureLocalhostTls(),
    directory = mkdtempSync(join(tmpdir(), "dohc-workspace-"));
  const storage = openSyncRelayStorage(join(directory, "relay.sqlite")) as StorageContext;
  storage.workspaces.claim({ workspaceId, ownerUserId: "owner", createdAtMs: 1 });
  const datasetHost = await lists?.(storage, directory);
  const server = createServer({
    key: await readFile(tls.key),
    cert: await readFile(tls.certificate),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No listener");
  const viewer = `https://127.0.0.1:${address.port}`,
    cookieName = getCookies({ baseURL: viewer }).sessionToken.name;
  const sessions = new Map<string, Email>();
  const accountFor = (cookie: string | null) => {
    const email = cookie?.startsWith(`${cookieName}=`)
      ? sessions.get(cookie.slice(cookieName.length + 1))
      : undefined;
    return email ? accounts[email] : null;
  };
  // Ana's other devices, beside whichever browser asks. A Bearer of the device's ID signs in while it is listed.
  const devices: AccountSessionSummary[] = [];
  const listed = (userId: string): AccountSessionSummary[] => [
    {
      sessionId: `${userId}-browser`,
      createdAtMs: Date.UTC(2026, 11, 24, 1),
      userAgent: agents.get(userId) ?? null,
      clientKind: "browser",
    },
    ...(userId === "owner" ? devices : []),
  ];
  const agents = new Map<string, string | null>();
  let ids = 0;
  const relay = createSyncRelayHandler({
    storage,
    ...(datasetHost ? { datasetHost } : {}),
    ...(serverCopies ? { serverCopies } : {}),
    discussionActivity: new DiscussionActivityHub(),
    shareWebOrigin: viewer,
    relayExchangeKey: exchangeKey,
    // share-web forwards the owner's browser to open a page with the account cookie it signed in with.
    resolvePhoneCapableAccountSession: async (request) => {
      const device = devices.find(
        ({ sessionId }) => request.headers.get("authorization") === `Bearer ${sessionId}`,
      );
      if (device)
        return {
          userId: "owner",
          sessionId: device.sessionId,
          expiresAtMs: Date.now() + 3_600_000,
          clientKind: device.clientKind ?? "phone",
        };
      const account = accountFor(request.headers.get("cookie"));
      if (!account) throw new UnauthorizedError();
      return {
        userId: account.id,
        sessionId: `${account.id}-browser`,
        expiresAtMs: Date.now() + 3_600_000,
        clientKind: "browser",
      };
    },
    accountSessions: {
      list: async (userId) => listed(userId),
      revoke: async ({ userId, sessionId }) => {
        const index = userId === "owner" ? devices.findIndex((d) => d.sessionId === sessionId) : -1;
        if (index < 0) return null;
        devices.splice(index, 1);
        return Date.now() + 3_600_000;
      },
      phoneSessionIsCurrent: async () => true,
      read: async () => new Map(),
    },
    lookupUserDisplayName: (userId) =>
      userId === "owner"
        ? "Ana"
        : (Object.values(accounts).find((account) => account.id === userId)?.name ?? null),
    resolveUserIdByEmail: (email) => (email in accounts ? accounts[email as Email].id : null),
    lookupUserEmail: (userId) => `${userId}@example.test`,
    lookupVerifiedUserEmail: (userId) => `${userId}@example.test`,
    newShareId: () => `share-${ids++}`,
    newGrantId: () => `grant-${ids++}`,
    namedBrowserSessionLimits: {
      maxSessions: 16,
      retentionMs: 60_000,
      maxPendingRequests: 16,
      maxRequestBytes: 100_000,
      maxResponseBytes: 200_000,
      timeoutMs: 10_000,
    },
    resolveActor(request, scope) {
      if (request.headers.get("authorization") === "Bearer owner")
        return { workspaceId: scope, userId: "owner" };
      const account = accountFor(request.headers.get("cookie"));
      if (!account) throw new UnauthorizedError();
      return { workspaceId: scope, userId: account.id };
    },
  });
  const owner = async (path: string, init: RequestInit = {}) => {
    const response = await relay(
      new Request(`https://relay.example.org${path}`, {
        ...init,
        headers: {
          authorization: "Bearer owner",
          ...(typeof init.body === "string" ? { "content-type": "application/json" } : {}),
          ...init.headers,
        },
      }),
    );
    expect(response.status, `${path}: ${await response.clone().text()}`).toBe(200);
    return response;
  };
  let originSeq = 0;
  const append = (ops: Array<{ opKind: string; payload: Record<string, unknown> }>) =>
    owner(`/sync/${workspaceId}/log`, {
      method: "POST",
      body: JSON.stringify({
        originId: "owner-desktop",
        ops: ops.map((op) => ({ ...op, originSeq: originSeq++, recordedAtMs: Date.now() })),
      }),
    });
  // As the owner's dohc writes: an overwrite states the version it replaces, and a new file states that there was none.
  const written = new Map<string, { sha: string; momentId: string }>();
  const write = async (path: string, text: string) => {
    const sha = createHash("sha256").update(text).digest("hex"),
      momentId = `moment-${originSeq}`,
      before = written.get(path);
    await owner(`/sync/${workspaceId}/blobs/${sha}`, { method: "PUT", body: Buffer.from(text) });
    await append([
      {
        opKind: "moment.append",
        payload: {
          momentId,
          versionId: "main",
          objectId: `object-${path}`,
          path,
          recordedAtMs: Date.now(),
          operation: "write",
          payloadBeforeBlobSha256: before?.sha ?? null,
          payloadBeforePath: before ? path : null,
          payloadAfterBlobSha256: sha,
          payloadAfterPath: path,
          metadata: { origin: "user" },
          ...(before
            ? {
                beforePresent: "present",
                beforeObjectId: `object-${path}`,
                beforeVersionId: "main",
                beforePath: path,
                beforeBlobSha256: before.sha,
                beforeLatestMomentId: before.momentId,
              }
            : { beforePresent: "null" }),
        },
      },
    ]);
    written.set(path, { sha, momentId });
  };
  const group = (wireId: string, name: string) => [
    {
      opKind: "chat.channel.create",
      payload: {
        channelId: `channel-${wireId}`,
        name,
        slug: name,
        kind: "channel",
        createdAtMs: 1,
        wireId,
        type: "both",
        purpose: "",
        folderPath: name,
      },
    },
    {
      opKind: "chat.thread.create",
      payload: {
        threadId: `thread-${wireId}`,
        title: "",
        createdAtMs: 2,
        channelSlug: name,
        channelWireId: wireId,
      },
    },
  ];
  const message = (wireId: string, id: string, body: string) => ({
    opKind: "chat.message.append",
    payload: {
      messageId: id,
      threadId: `thread-${wireId}`,
      authorKind: "human",
      authorDisplayName: "Ana",
      authorUserId: "owner",
      body,
      createdAtMs: Date.now(),
    },
  });
  const application = createShareWebApplication({
    relayUrl: "https://relay.example.org",
    publicRelayUrl: "https://relay.example.org",
    relayExchangeKey: exchangeKey,
    publicHosts: new Set([new URL(viewer).host]),
    viewerAssetsDir: fileURLToPath(new URL("../viewer/dist", import.meta.url)),
    accountAuth: { publicOrigin: viewer, upstreamUrl: "https://auth.example.org" },
    namedBrowserSessionLimits: {
      maxPendingRequests: 16,
      maxRequestBytes: 100_000,
      maxResponseBytes: 200_000,
      timeoutMs: 10_000,
    },
    fetchRelay: relay,
    fetchAuth: async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/auth/get-session") {
        const account = accountFor(request.headers.get("cookie"));
        return Response.json(
          account
            ? { user: { id: account.id, name: account.name }, session: { userId: account.id } }
            : null,
        );
      }
      if (path === "/api/auth/sign-in/email") {
        const input = (await request.json()) as { email: string; password: string };
        if (!(input.email in accounts) || input.password !== "fixture-password")
          return new Response(null, { status: 401 });
        const account = accounts[input.email as Email],
          token = `${account.id}-session`;
        sessions.set(token, input.email as Email);
        agents.set(account.id, request.headers.get("user-agent"));
        return Response.json(
          { redirect: false, user: { id: account.id, name: account.name } },
          {
            headers: {
              "set-cookie": `${cookieName}=${token}; Secure; HttpOnly; SameSite=Lax; Path=/`,
            },
          },
        );
      }
      if (path === "/api/auth/sign-out") {
        sessions.delete((request.headers.get("cookie") ?? "").slice(cookieName.length + 1));
        return Response.json(
          { success: true },
          {
            headers: {
              "set-cookie": `${cookieName}=; Max-Age=0; Secure; HttpOnly; SameSite=Lax; Path=/`,
            },
          },
        );
      }
      return new Response(null, { status: 404 });
    },
  });
  const failures: string[] = [],
    inflight = new Set<Promise<void>>();
  // Teardown waits for requests still running, so none reaches the relay's storage after it closes.
  server.on("request", (incoming, outgoing) => {
    const done = serve(incoming, outgoing);
    inflight.add(done);
    void done.finally(() => inflight.delete(done));
  });
  const serve = async (incoming: IncomingMessage, outgoing: ServerResponse) => {
    const controller = new AbortController();
    outgoing.on("close", () => {
      if (!outgoing.writableFinished) controller.abort();
    });
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers))
        if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(",") : value);
      const response = await application.handle(
        new Request(`https://${incoming.headers.host}${incoming.url}`, {
          method: incoming.method,
          headers,
          signal: controller.signal,
          ...(incoming.method === "POST" ? { body: Buffer.concat(chunks) } : {}),
        }),
      );
      outgoing.writeHead(response.status, {
        ...Object.fromEntries(response.headers),
        ...(response.headers.has("set-cookie")
          ? { "set-cookie": response.headers.getSetCookie() }
          : {}),
      });
      outgoing.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      if (!controller.signal.aborted) failures.push(String(error));
      if (!outgoing.headersSent) outgoing.writeHead(500);
      outgoing.end();
    }
  };

  const contexts: BrowserContext[] = [];
  const newPage = async (options: BrowserContextOptions = {}) => {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 1280, height: 800 },
      reducedMotion: "reduce",
      ...options,
    });
    contexts.push(context);
    const page = await context.newPage();
    page.on("pageerror", (error) => failures.push(String(error)));
    return page;
  };
  const signIn = async (page: Page, email: Email) => {
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill("fixture-password");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
  };
  const close = async () => {
    for (const context of contexts) await context.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await Promise.allSettled([...inflight]);
    await datasetHost?.close();
    storage.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
  };
  return {
    viewer,
    relay,
    devices,
    storage,
    datasetHost,
    failures,
    owner,
    append,
    write,
    group,
    message,
    newPage,
    signIn,
    close,
  };
}
