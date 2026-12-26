import { listenLoopback } from "./testing/nativeLoopback.js";
import { createServer as createHttpsServer } from "node:https";
import {
  chromium,
  expect as browserExpect,
  type Browser,
  type BrowserContext,
} from "@playwright/test";
import { sha256Hex as hash } from "@dohc/workspace-core/hash";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getCookies } from "better-auth/cookies";
import { nativeProofDatabase } from "./testing/nativeProofDatabase.js";
import { expect, it, vi } from "vitest";
import { markdownToYDoc } from "@dohc/ydoc-projection";
import { createLiveValidationExecutor } from "../../sync-relay/src/liveValidation.js";
import { closeServer, serveFetchHandler } from "@dohc/service-http";
import { createSessionActorResolver } from "@dohc/workspace-auth/session";
import {
  validationPolicy,
  frames,
  browserLimits,
  routeLimits,
  namedProofInputs,
  createProofAccounts,
  seedProofWorkspace,
  createProofDeployment,
  provisionProofWorkspace,
  registerProofDocument,
  grantProofShares,
} from "./testing/namedProof.js";
import { startServiceLiveHost } from "../../sync-relay/src/serviceLiveHost.js";
import { startRelay } from "../../sync-relay/src/relay.js";
import { createNamedFrameChanges } from "../../sync-relay/src/liveHostChanges.js";
import { createShareWebApplication } from "./server.js";
import { namedTestGateway } from "./testing/namedTestGateway.js";
import { ensureLocalhostTls } from "./testing/device-control/localhostTls.js";

const exchangeKey = "native-network-exchange-".repeat(2),
  ticketKey = "native-network-tickets-".repeat(2);
// Opt-in integration filename. The pinned serial harness must select this file explicitly.
it("edits through real Chromium invitations, BetterAuth and the native daemon over HTTPS and WSS", async () => {
  const { executable, expectedHash, output, connectionString } = namedProofInputs("named network");
  const root = mkdtempSync(join(resolve(output), "named-network-")),
    workspace = join(root, "workspace");
  mkdirSync(workspace);
  const database = nativeProofDatabase(connectionString, "share_web_native", 5000);
  const tls = await ensureLocalhostTls();
  const publicHttps = createHttpsServer({
    key: readFileSync(tls.key),
    cert: readFileSync(tls.certificate),
  });
  const publicHttpsPort = await listenLoopback(publicHttps);
  const audience = `https://127.0.0.1:${publicHttpsPort}`;
  try {
    const pool = await database.open();
    const { auth, relayAuth, ownerUser, password, users } = await createProofAccounts(
      pool,
      audience,
    );
    const mainVersionId = await seedProofWorkspace(executable, workspace, "named network");
    const { deployment, serviceConfig } = createProofDeployment(root, workspace, executable);
    const ownerDoc = markdownToYDoc("Hello"),
      sharedChanges = createNamedFrameChanges(16);
    let released!: () => void;
    const noListeners = new Promise<void>((resolve) => {
      released = resolve;
    });
    const frameChanges = {
      ...sharedChanges,
      subscribe(...args: Parameters<typeof sharedChanges.subscribe>) {
        const remove = sharedChanges.subscribe(...args);
        return () => {
          remove();
          if (sharedChanges.listenerCount() === 0) released();
        };
      },
    };
    let active: Awaited<ReturnType<typeof startServiceLiveHost>> | undefined;
    const closes: (() => Promise<void>)[] = [],
      contexts: BrowserContext[] = [],
      upgrades: Promise<void>[] = [];
    let browser: Browser | undefined;
    const browserErrors: string[] = [];
    const requests: { accountId: string; path: string; status: number }[] = [];
    const results: Record<string, unknown> = {};
    try {
      const validationExecutor = createLiveValidationExecutor();
      closes.push(() => validationExecutor.close());
      const validate = validationExecutor.validator(validationPolicy);
      const authHttp = serveFetchHandler({
        handler: (request) => auth.handler(request),
        maxBodyBytes: () => 8192,
        oversized: () => new Response(null, { status: 404 }),
        failure: () => new Response(null, { status: 500 }),
      });
      const authHttpPort = await listenLoopback(authHttp);
      closes.push(() => closeServer(authHttp, 0));
      const authUrl = `http://127.0.0.1:${authHttpPort}`;
      const { storage } = deployment;
      provisionProofWorkspace(storage, ownerUser.id);
      active = await startServiceLiveHost({
        trustedAccount: (accountId: string) => ({ accountId, name: accountId }),
        configPath: serviceConfig,
        ...deployment,
        frameChanges,
      });
      const { document } = registerProofDocument(
        storage,
        active.coordinate,
        ownerDoc,
        mainVersionId,
        "markdown",
      );
      grantProofShares(storage, ownerUser, users);
      // The relay main runs, with this proof's service host, accounts and limits.
      const relay = await startRelay({
        storage,
        deployment,
        accounts: { actor: createSessionActorResolver(relayAuth) },
        linkKey: ticketKey,
        exchangeKey,
        shareWeb: {
          origin: audience,
          browserSessions: { ...browserLimits, maxSessions: 8, retentionMs: 120000 },
        },
        live: {
          config: {
            tickets: { retainedTicketsPerPrincipalGrant: 4, expiredTicketCleanupBatchSize: 2 },
            transport: routeLimits,
            frames,
            host: {
              maxClientVectorBytes: 100000,
              maxSyncOutputBytes: 1000000,
              maxAppliedUpdateBytes: 1000000,
              maxSubmissionBytes: 1000000,
              maxAdmissionBytes: 4000000,
            },
            validation: validationPolicy,
            validate,
            maxListeners: 16,
          },
          frameChanges,
        },
        liveHosts: () => ({ service: () => active }),
      });
      closes.push(() => relay.close());
      const relayUrl = relay.url;
      const application = createShareWebApplication({
        relayUrl,
        publicRelayUrl: audience,
        relayExchangeKey: exchangeKey,
        publicHosts: new Set([new URL(audience).host]),
        accountAuth: { publicOrigin: audience, upstreamUrl: authUrl },
        namedBrowserSessionLimits: browserLimits,
        namedLiveTickets: true,
        viewerAssetsDir: resolve(
          new URL("../viewer/dist", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
        ),
        namedRecipientBrowserLimits: {
          provider: {
            frames,
            maxPendingUpdateBytes: 2000000,
            maxPendingUpdates: 4,
            maxDeliveryAttempts: 3,
          },
          maxHttpResponseBytes: 8192,
          maxSocketBufferedBytes: 2000000,
          connectTimeoutMs: 30000,
          sendTimeoutMs: 30000,
          drainPollMs: 10,
        },
      });
      const gateway = namedTestGateway(application, {
        publicOrigin: audience,
        relayUrl,
        exchangeKey,
        handshakeTimeoutMs: 30000,
        limits: {
          maxConnections: 4,
          maxConnectionsPerWorkspace: 96,
          reservedOwnerConnections: 0,
          maxConnectionsPerSession: 3,
          maxConnectionsPerPrincipal: 3,
          maxConnectionsPerGrant: 4,
          maxBufferedBytes: 134217728,
          maxBufferedBytesPerPrincipal: 100663296,
          maxBufferedBytesPerShare: 134217728,
          maxBufferedBytesPerWorkspace: 134217728,
          maxFrameBytes: 65536,
          maxPendingBytes: 4 * 1024 * 1024,
          maxPendingFrames: 64,
          maxFragments: 8,
          maxBufferedChunks: 64,
          upgradeTimeoutMs: 30000,
          idleTimeoutMs: 60000,
          drainTimeoutMs: 1000,
        },
      });
      const publicHttp = serveFetchHandler({
        handler: application.handle,
        maxBodyBytes: () => 8192,
        oversized: () => new Response(null, { status: 404 }),
        failure: () => new Response(null, { status: 500 }),
      });
      publicHttps.on("request", (request, response) =>
        publicHttp.emit("request", request, response),
      );
      publicHttps.on("upgrade", (request, socket, head) => {
        upgrades.push(gateway.handleUpgrade(request, socket, head));
      });
      closes.push(async () => gateway.close());
      browser = await chromium.launch({ headless: true });
      async function openInvitation(user: (typeof users)[number], grantId: string) {
        const context = await browser!.newContext({
          ignoreHTTPSErrors: true,
          viewport: { width: 1280, height: 860 },
        });
        contexts.push(context);
        await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
        const page = await context.newPage();
        page.on("pageerror", (error) => browserErrors.push(String(error)));
        page.on("response", (response) => {
          const url = new URL(response.url());
          if (url.pathname.startsWith("/api/"))
            requests.push({ accountId: user.id, path: url.pathname, status: response.status() });
        });
        await page.goto(`${audience}/s/edit/${encodeURIComponent(grantId)}`);
        await page.getByLabel("Email", { exact: true }).fill(user.email);
        await page.getByLabel("Password", { exact: true }).fill(password);
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        await browserExpect(
          page.getByRole("button", { name: "Sign out", exact: true }),
        ).toBeVisible();
        const cookieName = getCookies({ baseURL: audience }).sessionToken.name;
        const cookie = (await context.cookies()).find((row) => row.name === cookieName);
        expect(cookie).toMatchObject({
          secure: true,
          httpOnly: true,
          sameSite: "Lax",
          path: "/",
          domain: "127.0.0.1",
        });
        const editor = page.getByRole("textbox", { name: "Shared file editor" });
        return { page, editor };
      }
      const first = await openInvitation(users[0]!, "grant-0"),
        peer = await openInvitation(users[1]!, "grant-1");
      for (const recipient of [first, peer]) {
        await recipient.page.getByRole("button", { name: "docs/a.md", exact: true }).click();
        await browserExpect(recipient.editor).toHaveAttribute("contenteditable", "true", {
          timeout: browserLimits.timeoutMs,
        });
        await browserExpect(recipient.editor).toHaveText("Hello");
        await browserExpect(recipient.page.getByRole("status")).toContainText("Ready to edit");
        await browserExpect(recipient.page.getByRole("status")).not.toContainText("Changes saved");
      }
      for (const user of users)
        for (const path of [
          "/api/account/session",
          "/api/account/sign-in",
          "/api/live/named-documents",
          "/api/live/named-session",
          "/api/live/named-ticket",
        ]) {
          // Playwright may report a response after the page has used it.
          await vi.waitFor(() =>
            expect(requests).toContainEqual({ accountId: user.id, path, status: 200 }),
          );
        }
      const wrongGrant = await openInvitation(users[1]!, "grant-0");
      await browserExpect(wrongGrant.page.getByRole("alert")).toBeVisible();
      await browserExpect(
        wrongGrant.page.getByRole("button", { name: "docs/a.md", exact: true }),
      ).toHaveCount(0);
      await vi.waitFor(() =>
        expect(requests).toContainEqual({
          accountId: users[1]!.id,
          path: "/api/live/named-documents",
          status: 404,
        }),
      );
      results.authentication = {
        accountIds: users.map((user) => user.id),
        requests,
        wrongGrantRefused: true,
      };
      const actor = { kind: "owner", userId: ownerUser.id } as const;
      const current = storage.resolveCurrentLiveDocumentBinding({ document, actor });
      if (current.kind !== "current") throw Error("Current binding unavailable.");
      const capture = await active.captureNative(current.binding);
      results.registrationId = capture.registrationId;
      const nativeRequest = () => ({
        id: capture.nextRequestId(),
        workspace: capture.workspace,
        registrationId: capture.registrationId,
        deadlineMs: capture.deadlineMs,
      });
      const lastReceipt = () => {
        const cut = storage.readLiveUpdateJournalCut({ document });
        if (cut.kind !== "cut") throw Error("Journal cut unavailable.");
        return (cut.cut.suffix.at(-1)?.metadata ?? cut.cut.checkpoint.metadata)?.accepted.receipt;
      };
      // The relay's room answers a browser's edit at once and saves it to the journal later,
      // under the room's own delivery. The engine only ever sees those saves.
      const nativeAck = async (before: string | undefined) => {
        const receipt = await vi.waitFor(
          () => {
            const saved = lastReceipt();
            if (!saved || saved.deliveryId === before)
              throw Error("Accepted browser update missing.");
            return saved;
          },
          { timeout: 30000 },
        );
        await active!.drain(document);
        const ack = await capture.client.readLiveApplicationAck(nativeRequest(), {
          deliveryId: receipt.deliveryId,
          updateDigest: receipt.updateDigest,
        });
        expect(ack).toMatchObject(receipt);
        return ack;
      };
      const beforeAlice = lastReceipt()?.deliveryId;
      await first.editor.click();
      await first.page.keyboard.press("Control+End");
      await first.page.keyboard.insertText(" From Alice in Chromium.");
      await browserExpect(first.page.getByRole("status")).toContainText("Changes saved");
      await browserExpect(peer.editor).toContainText("From Alice in Chromium.");
      const browserAck = await nativeAck(beforeAlice);
      results.browserAck = browserAck;
      const firstSettlement = await active.settle(document);
      expect(firstSettlement).toMatchObject({ materialized: true });
      const firstMarkdown = readFileSync(join(workspace, "docs/a.md"), "utf8");
      expect(firstMarkdown).toContain("From Alice in Chromium.");
      results.firstSettlement = firstSettlement;
      expect((await active.captureNative(current.binding)).registrationId).toBe(
        capture.registrationId,
      );
      await peer.editor.click();
      await peer.page.keyboard.press("Control+End");
      await peer.page.keyboard.insertText(" From Bob after settlement.");
      await browserExpect(peer.page.getByRole("status")).toContainText("Changes saved");
      await browserExpect(first.editor).toContainText("From Bob after settlement.");
      const afterAck = await nativeAck(browserAck!.deliveryId);
      results.afterSettlementAck = afterAck;
      expect(afterAck!.journalCursor).toBeGreaterThan(browserAck!.journalCursor);
      const secondSettlement = await active.settle(document);
      expect(secondSettlement).toMatchObject({ materialized: true });
      const settledMarkdown = readFileSync(join(workspace, "docs/a.md"), "utf8");
      expect(settledMarkdown).toContain("From Alice in Chromium.");
      expect(settledMarkdown).toContain("From Bob after settlement.");
      results.secondSettlement = secondSettlement;
      results.settledMarkdown = settledMarkdown;
      await first.page.screenshot({ path: join(root, "alice-edited.png"), fullPage: true });
      await peer.page.screenshot({ path: join(root, "bob-edited.png"), fullPage: true });
      for (const index of [0, 1])
        expect(
          storage.revokeShareGrant({
            shareId: `share-${index}`,
            grantId: `grant-${index}`,
            revokedAtMs: Date.now(),
            expectedDependentGrantIds: [],
            guard: storage.captureStanding(),
          }).ok,
        ).toBe(true);
      await noListeners;
      for (const recipient of [first, peer])
        await browserExpect(recipient.editor).toHaveAttribute("contenteditable", "false");
      expect(frameChanges.listenerCount()).toBe(0);
      results.grantRetired = true;
      await first.page.getByRole("button", { name: "Refresh files", exact: true }).click();
      await browserExpect(first.page.getByRole("alert")).toContainText(
        "The owner removed your access.",
      );
      await browserExpect(
        first.page.getByRole("button", { name: "docs/a.md", exact: true }),
      ).toHaveCount(0);
      await first.page.screenshot({ path: join(root, "revoked.png"), fullPage: true });
      expect(browserErrors).toEqual([]);
      await active.close();
      active = undefined;
      const engine = new DatabaseSync(join(workspace, ".dohc", "engine", "engine.db"), {
        readOnly: true,
      });
      try {
        const applications = engine
          .prepare(
            "SELECT delivery_id, update_digest FROM live_device_update_applications ORDER BY journal_cursor",
          )
          .all();
        expect(applications.length).toBeGreaterThanOrEqual(2);
        expect(applications[0]).toEqual({
          delivery_id: browserAck!.deliveryId,
          update_digest: browserAck!.updateDigest,
        });
        expect(applications[1]).toEqual({
          delivery_id: afterAck!.deliveryId,
          update_digest: afterAck!.updateDigest,
        });
        results.persistedApplications = applications;
      } finally {
        engine.close();
      }
      expect(hash(readFileSync(executable))).toBe(expectedHash);
      writeFileSync(
        join(root, "result.json"),
        JSON.stringify(
          {
            verdict: "PASS",
            executable,
            sha256: expectedHash,
            proofMode: "authenticated-native",
            scope:
              "Real Chromium invitation UI over HTTPS/WSS, BetterAuth/Postgres sign-in, integrated selected-grant navigation, native daemon ACKs and persisted applications, two named principals, peer updates, settlement and revocation. Test TLS certificate trusted only by isolated browser contexts.",
            results,
          },
          null,
          2,
        ),
      );
    } finally {
      for (const [index, context] of contexts.entries()) {
        try {
          await context.tracing.stop({ path: join(root, `browser-${index}.zip`) });
        } finally {
          await context.close();
        }
      }
      await browser?.close();
      for (const close of closes.reverse()) await close();
      await Promise.allSettled(upgrades);
      await active?.close();
      deployment.storage.close();
      ownerDoc.destroy();
    }
  } finally {
    await new Promise<void>((done) => publicHttps.close(() => done()));
    await database.close();
  }
}, 120000);
