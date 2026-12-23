import http2 from "node:http2";
import type https from "node:https";
import type { Duplex } from "node:stream";
import type { IncomingMessage } from "node:http";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  chromium,
  expect,
  type ElectronApplication,
  type Locator,
  type Page,
  type TestInfo,
} from "@playwright/test";
import { createLiveBufferBudget } from "@dohc/live-session-contract/live-connection";
import { createLiveGateway } from "../../../../services/share-web/src/liveGateway";
import { createShareWebApplication } from "../../../../services/share-web/src/server";
import { selfHostLiveProfile } from "../../../../services/sync-relay/src/selfHostLiveProfile";
import { desktopRoot } from "./desktopApp";
import { holdSystemClipboard } from "./systemClipboard";

export const sharedDatasetViewerOrigin = "https://viewer.example.com";

/** Copies the app link from the owner's Publish box row, as a person would. */
export async function copyAppLink(testInfo: TestInfo, app: ElectronApplication, row: Locator) {
  const url = await holdSystemClipboard(testInfo, async (remainingMs) => {
    await app.evaluate(({ clipboard }) => clipboard.writeText(""));
    await row
      .getByRole("button", { name: "Copy app link", exact: true })
      .click({ timeout: remainingMs() });
    await expect
      .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()), { timeout: remainingMs() })
      .toContain("?app=");
    return app.evaluate(({ clipboard }) => clipboard.readText());
  });
  expect(new URL(url).origin).toBe(sharedDatasetViewerOrigin);
  return url;
}

/** Opens a copied app link the way a guest does: the link lands on the app, which opens on request. */
export async function openAppLink(page: Page, url: string) {
  await page.goto(url);
  await page.getByRole("button", { name: "Open app", exact: true }).click();
}

/** Real HTTPS with a test-only certificate and browser-local DNS; no host settings change. */
// Edit share links need the release and the live editor's limits; these are small test bounds.
const editLinkOptions = {
  publicEditRelease: { version: 1 as const },
  linkLive: {
    publicOrigin: sharedDatasetViewerOrigin,
    requests: {
      maxPendingRequests: 4,
      maxRequestBytes: 2048,
      maxResponseBytes: 8192,
      timeoutMs: 1000,
    },
    editor: {
      provider: {
        frames: {
          receive: {
            maxFrameBytes: 1024,
            maxStateVectorBytes: 4096,
            maxUpdateBytes: 8192,
            maxSyncBytes: 16384,
          },
          maxQueuedBytes: 16384,
          maxQueuedFrames: 64,
          maxControlBytes: 4096,
          maxControlFrames: 8,
          maxAssemblyBytes: 16384,
        },
        maxPendingUpdateBytes: 16384,
        maxPendingUpdates: 8,
        maxDeliveryAttempts: 4,
      },
      maxHttpResponseBytes: 16384,
      maxSocketBufferedBytes: 16384,
      connectTimeoutMs: 2000,
      sendTimeoutMs: 500,
      drainPollMs: 10,
    },
  },
};

export async function startSharedDatasetBrowser(input: {
  relayUrl: string;
  exchangeKey: string;
  /** HTTP round trip for the viewer and app host. The internal relay hop stays local. */
  clientRttMs?: number;
  editLinks?: boolean;
  /** The edit link's browser takes a self-hosted server's limits, not the small test bounds. */
  selfHostLinkLimits?: boolean;
}) {
  const viewerAssetsDir = join(desktopRoot, "../../services/share-web/viewer/dist");
  if (!existsSync(join(viewerAssetsDir, "index.html"))) {
    throw new Error(
      `Missing share-web viewer build at ${viewerAssetsDir}. Run pnpm --filter @dohc/share-web build (or pnpm qa:prepare) before desktop e2e tests.`,
    );
  }
  const { tls, cert } = testCertificate();
  const spki = createHash("sha256")
    .update(cert.publicKey.export({ type: "spki", format: "der" }))
    .digest("base64");
  const failures: string[] = [];
  // One key for every application this starts, as a deployment keeps its key through a restart.
  const sessionSealKey = randomBytes(32).toString("base64url");
  const createApplication = () =>
    createShareWebApplication({
      relayUrl: input.relayUrl,
      publicRelayUrl: input.relayUrl,
      relayExchangeKey: input.exchangeKey,
      sessionSealKey,
      publicHosts: new Set(["viewer.example.com"]),
      viewerAssetsDir,
      appLaunch: { viewerOrigin: sharedDatasetViewerOrigin, appDomain: "example.net" },
      ...(input.editLinks ? editLinkOptions : {}),
      ...(input.editLinks && input.selfHostLinkLimits
        ? {
            linkLive: {
              publicOrigin: sharedDatasetViewerOrigin,
              requests: selfHostLiveProfile().requests,
              editor: selfHostLiveProfile().editor,
            },
          }
        : {}),
    });
  let application = createApplication();
  // Set while the share service is away: its address answers nothing.
  let away = false;
  // HTTP/2, as a self-hosted server's Caddy answers browsers. The live editor's socket still connects over HTTP/1.1.
  const options = { ...tls, allowHTTP1: true };
  const server = http2.createSecureServer(options, async (request, response) => {
    // Node can hand over a request from a connection that is already closed.
    if (away) return;
    try {
      const host = request.headers.host ?? request.headers[":authority"]!;
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      if (input.clientRttMs) await delay(input.clientRttMs / 2);
      const headers = new Headers({ host });
      for (const [name, value] of Object.entries(request.headers))
        if (value !== undefined && !name.startsWith(":"))
          headers.set(name, Array.isArray(value) ? value.join(",") : value);
      const result = await application.handle(
        new Request(`https://${host}${request.url}`, {
          method: request.method,
          headers,
          ...(["GET", "HEAD"].includes(request.method!) ? {} : { body: Buffer.concat(chunks) }),
        }),
      );
      if (input.clientRttMs) await delay(input.clientRttMs / 2);
      response.writeHead(result.status, {
        ...Object.fromEntries(result.headers),
        ...(result.headers.has("set-cookie")
          ? { "set-cookie": result.headers.getSetCookie() }
          : {}),
      });
      response.end(Buffer.from(await result.arrayBuffer()));
    } catch (error) {
      failures.push(String(error));
      response.writeHead(500);
      response.end();
    }
  });
  const connections = new Set<Duplex>();
  server.on("secureConnection", (socket) => {
    if (away) {
      socket.destroy();
      return;
    }
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });
  const closeConnections = () => connections.forEach((socket) => socket.destroy());
  // The live editor's socket, built as share-web's main.ts builds it, with a self-hosted server's limits.
  const limits = selfHostLiveProfile().gateway;
  const createLinkGateway = () =>
    application.linkLive
      ? createLiveGateway({
          bufferBudget: createLiveBufferBudget(limits.maxBufferedBytes),
          publicHosts: new Set(["viewer.example.com"]),
          publicOrigin: sharedDatasetViewerOrigin,
          path: "/api/live/link",
          limits,
          resolveSession: application.linkLive.resolveSession,
          openHostRoute: application.linkLive.openHostRoute,
        })
      : undefined;
  let linkGateway = createLinkGateway();
  if (linkGateway)
    server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      // The gateway closes its own sockets.
      connections.delete(socket);
      if (!away && request.url?.startsWith("/api/live/link?") && linkGateway)
        void linkGateway.handleUpgrade(request, socket, head);
      else socket.destroy();
    });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No TLS listener.");
  const closeServer = async () => {
    linkGateway?.close();
    closeConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  try {
    const browser = await chromium.launch({
      headless: true,
      args: [
        `--ignore-certificate-errors-spki-list=${spki}`,
        `--host-resolver-rules=MAP viewer.example.com 127.0.0.1:${address.port},MAP *.example.net 127.0.0.1:${address.port}`,
        "--no-proxy-server",
      ],
    });
    return {
      browser,
      failures,
      // Always the running share-web, so a handle taken before restart() reaches the new one.
      handle: (request: Request) => application.handle(request),
      // A share-web restart: a new process's memory behind the same address. The relay keeps what lasts.
      restart() {
        linkGateway?.close();
        application = createApplication();
        linkGateway = createLinkGateway();
      },
      // A restart as a server has it: the service is gone for `ms`, and its address answers nothing until the
      // new process is up.
      async restartAfter(ms: number) {
        linkGateway?.close();
        away = true;
        closeConnections();
        await new Promise((resolve) => setTimeout(resolve, ms));
        application = createApplication();
        linkGateway = createLinkGateway();
        away = false;
      },
      async close() {
        try {
          await browser.close();
        } finally {
          await closeServer();
        }
      },
    };
  } catch (error) {
    await closeServer();
    throw error;
  }
}

/** A certificate for the viewer and app hosts. Windows makes it with PowerShell, other hosts with OpenSSL. */
export function testCertificate(): { tls: https.ServerOptions; cert: X509Certificate } {
  if (process.platform !== "win32") {
    // Files, not /dev/stdin and /dev/stdout: on Linux a child's stdio is a socket, which those can't open.
    const dir = mkdtempSync(join(tmpdir(), "dohc-dataset-cert-"));
    try {
      const [config, keyPath, certPath] = [
        join(dir, "req.cnf"),
        join(dir, "key.pem"),
        join(dir, "cert.pem"),
      ];
      writeFileSync(
        config,
        "[req]\ndistinguished_name=dn\nx509_extensions=leaf\nprompt=no\n[dn]\nCN=dohc-dataset-test\n" +
          "[leaf]\nsubjectAltName=DNS:viewer.example.com,DNS:*.example.net\n",
      );
      execFileSync(
        "/usr/bin/openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-days",
          "1",
          "-config",
          config,
          "-keyout",
          keyPath,
          "-out",
          certPath,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      const certPem = readFileSync(certPath, "utf8");
      return {
        tls: { key: readFileSync(keyPath, "utf8"), cert: certPem },
        cert: new X509Certificate(certPem),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const certificateScript = `$rsa=[System.Security.Cryptography.RSA]::Create(2048)
$req=[System.Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=dohc-dataset-test',$rsa,[System.Security.Cryptography.HashAlgorithmName]::SHA256,[System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
$san=[System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
$san.AddDnsName('viewer.example.com');$san.AddDnsName('*.example.net')
$req.CertificateExtensions.Add($san.Build())
$cert=$req.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-5),[DateTimeOffset]::UtcNow.AddHours(1))
[Convert]::ToBase64String($cert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx,''))
[Convert]::ToBase64String($cert.RawData)
$cert.Dispose();$rsa.Dispose()`;
  const [pfxText, certText] = execFileSync(
    "pwsh.exe",
    ["-NoProfile", "-NonInteractive", "-Command", certificateScript],
    { encoding: "utf8", windowsHide: true },
  )
    .trim()
    .split(/\r?\n/);
  return {
    tls: { pfx: Buffer.from(pfxText!, "base64"), passphrase: "" },
    cert: new X509Certificate(Buffer.from(certText!, "base64")),
  };
}
