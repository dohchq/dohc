// The self-hosted server this commit builds, run on the test machine: its account server, relay and
// share-web from their production builds, behind an HTTPS front that routes as tools/self-host/Caddyfile does.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { get, request, type IncomingMessage } from "node:http";
import { createServer } from "node:https";
import type { Duplex } from "node:stream";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startSmtpCapture } from "../../../../services/workspace-api/e2e/smtpCapture";
import { installedReaderConfig } from "../../src/workspaces/installedReaderConfig";
import { redact } from "./redact.ts";

const repository = fileURLToPath(new URL("../../../../", import.meta.url));
const PORTS = { account: 17_861, relay: 17_881, shareWeb: 17_901 };
const ACCOUNT_PATH = /^\/(?:account(?:\/.*)?|device|api\/auth\/.*|\.well-known\/dohc-server)$/u;

export interface ReleaseServer {
  origin: string;
  mail: string[];
  /** Every bearer a computer has sent, oldest first. Kept in memory to check that sign-out ends it. */
  bearers: string[];
  /** Drops every connection and refuses new ones, as a server that can't be reached does. */
  cut(): Promise<void>;
  restore(): Promise<void>;
  /** Service output and counts of refused requests, with bearers, codes and links removed. */
  output(): string;
  close(): Promise<void>;
}

export async function startReleaseServer(input: {
  directory: string;
  host: string;
  port: number;
  tls: { certificate: string; key: string; caPath: string };
  /** The resources folder of the packaged app whose engine and reader the server's own host uses. */
  resources: string;
  postgresUrl: string;
}): Promise<ReleaseServer> {
  const publicHost = `${input.host}:${input.port}`;
  const origin = `https://${publicHost}`;
  const mail = await startSmtpCapture();
  const bearers: string[] = [];
  const children: Array<{ name: string; child: ChildProcess; exited: Promise<void> }> = [];
  let output = "";
  const refused = new Map<string, { count: number; first: string; last: string }>();
  const refuse = (what: string, at: string) => {
    const seen = refused.get(what) ?? { count: 0, first: at, last: at };
    refused.set(what, { count: seen.count + 1, first: seen.first, last: at });
  };
  // The services never see these. Only plain words of the path are kept, so no id or link reaches the log.
  const lost = (incoming: IncomingMessage, error: NodeJS.ErrnoException) => {
    const route = new URL(incoming.url ?? "/", origin).pathname
      .split("/")
      .map((part) => (/^[a-z-]{0,24}$/u.test(part) ? part : ":id"))
      .join("/");
    const why = error.code ?? error.name;
    refuse(
      `${incoming.method} ${route} lost between front and service (${why})`,
      new Date().toISOString(),
    );
  };

  const upgraded = new Set<Duplex>();
  const target = (path: string) => {
    if (path.startsWith("/internal/")) return undefined;
    if (ACCOUNT_PATH.test(path)) return PORTS.account;
    return path.startsWith("/sync/") ? PORTS.relay : PORTS.shareWeb;
  };
  const upstream = (incoming: IncomingMessage) => {
    const port = target(new URL(incoming.url ?? "/", origin).pathname);
    const bearer = /^Bearer (.+)$/u.exec(incoming.headers.authorization ?? "")?.[1];
    // The server's own copies of a home sync through this address too, with credentials no computer holds.
    const own = /^dohc-(?:automation|service)-v1\./u.test(bearer ?? "");
    if (bearer && !own && !bearers.includes(bearer)) bearers.push(bearer);
    return port === undefined
      ? undefined
      : request({
          host: "127.0.0.1",
          port,
          path: incoming.url,
          method: incoming.method,
          headers: {
            ...incoming.headers,
            "x-forwarded-for": "127.0.0.1",
            "x-forwarded-host": publicHost,
            "x-forwarded-proto": "https",
          },
        });
  };
  const front = createServer(
    { cert: input.tls.certificate, key: input.tls.key },
    (incoming, outgoing) => {
      if (incoming.url === "/") return void outgoing.writeHead(302, { location: "/account" }).end();
      const onward = upstream(incoming);
      if (!onward) return void outgoing.writeHead(404).end();
      onward.on("response", (response) => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.on("error", (error) => {
          if (!outgoing.destroyed) lost(incoming, error);
          outgoing.destroy();
        });
        response.pipe(outgoing);
      });
      onward.on("error", (error) => {
        // A computer that hung up first lost nothing.
        if (outgoing.destroyed) return;
        lost(incoming, error);
        if (outgoing.headersSent) outgoing.destroy();
        else outgoing.writeHead(502).end();
      });
      incoming.on("error", () => onward.destroy());
      outgoing.once("close", () => onward.destroy());
      incoming.pipe(onward);
    },
  );
  front.on("upgrade", (incoming, socket: Duplex, head: Buffer) => {
    upgraded.add(socket);
    socket.once("close", () => upgraded.delete(socket));
    socket.on("error", () => undefined);
    const onward = upstream(incoming);
    if (!onward) return void socket.destroy();
    socket.once("close", () => onward.destroy());
    onward.on("error", (error) => {
      if (!socket.destroyed) lost(incoming, error);
      socket.destroy();
    });
    const answer = (response: IncomingMessage) => {
      const lines = [`HTTP/1.1 ${response.statusCode} ${response.statusMessage}`];
      for (let index = 0; index < response.rawHeaders.length; index += 2)
        lines.push(`${response.rawHeaders[index]}: ${response.rawHeaders[index + 1]}`);
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    };
    onward.on("response", (response) => {
      answer(response);
      response.pipe(socket);
    });
    onward.on("upgrade", (response, server: Duplex, first: Buffer) => {
      answer(response);
      if (first.length) socket.write(first);
      if (head.length) server.write(head);
      server.on("error", () => socket.destroy());
      server.once("close", () => socket.destroy());
      socket.once("close", () => server.destroy());
      server.pipe(socket).pipe(server);
    });
    onward.end();
  });
  const listen = () =>
    new Promise<void>((resolve, reject) => {
      front.once("error", reject);
      front.listen(input.port, "127.0.0.1", () => {
        front.off("error", reject);
        resolve();
      });
    });
  const cut = async () => {
    const closed = new Promise<void>((resolve) => front.close(() => resolve()));
    for (const socket of upgraded) socket.destroy();
    front.closeAllConnections();
    await closed;
  };

  const shared: NodeJS.ProcessEnv = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !/^(DOHC_|NODE_|SYNC_RELAY_|GITHUB_|ACTIONS_|GH_)/iu.test(key),
      ),
    ),
    NODE_ENV: "production",
    NODE_EXTRA_CA_CERTS: input.tls.caPath,
    POSTGRES_URL: input.postgresUrl,
    // The same for every server of one run, because they share its database.
    BETTER_AUTH_SECRET: createHash("sha256").update(input.tls.key).digest("hex"),
    DOHC_SMTP_HOST: "127.0.0.1",
    DOHC_SMTP_PORT: String(mail.port),
    DOHC_SMTP_SECURE: "false",
    DOHC_SMTP_FROM: "dohc <noreply@example.test>",
  };
  const run = (name: string, env: NodeJS.ProcessEnv) => {
    // Windows has no SIGTERM, so a message asks the service to stop and close its engine.
    const main = JSON.stringify(
      pathToFileURL(join(repository, "services", name, "dist/main.js")).href,
    );
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `process.on("message", (message) => { if (message === "stop") process.emit("SIGTERM"); }); await import(${main});`,
      ],
      {
        cwd: join(repository, "services", name),
        env: { ...shared, ...env },
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      },
    );
    for (const stream of [child.stdout!, child.stderr!])
      createInterface({ input: stream }).on("line", (line) => {
        const request = / request (\S+) (\w+ .+ (\d)\d\d)$/u.exec(line);
        if (!request) return void (output = `${output}[${name}] ${line}\n`.slice(-32_768));
        const [, at, what, kind] = request as unknown as [string, string, string, string];
        if (Number(kind) < 4) return;
        refuse(what, at);
      });
    children.push({
      name,
      child,
      exited: new Promise((resolve) => child.once("close", () => resolve())),
    });
    return child;
  };
  const ready = async (name: string, port: number, path: string, child: ChildProcess) => {
    const until = Date.now() + 90_000;
    while (Date.now() < until) {
      if (child.exitCode !== null)
        throw new Error(`${name} exited with ${child.exitCode}.\n${redact(output)}`);
      const status = await new Promise<number | undefined>((resolve) =>
        get({ host: "127.0.0.1", port, path, headers: { host: publicHost } }, (response) => {
          response.resume();
          resolve(response.statusCode);
        }).on("error", () => resolve(undefined)),
      );
      if (status === 200) return;
      await delay(250);
    }
    throw new Error(`${name} was not ready in 90 s.\n${redact(output)}`);
  };
  const close = async () => {
    for (const { child } of [...children].reverse())
      if (child.connected) child.send("stop", () => undefined);
    for (const { child, exited } of children) {
      const force = setTimeout(() => child.kill("SIGKILL"), 20_000);
      await exited;
      clearTimeout(force);
    }
    if (front.listening) await cut();
    await mail.close();
  };

  try {
    execFileSync(process.execPath, [join(repository, "scripts/migrate-postgres.mjs")], {
      env: shared,
      stdio: "pipe",
    });
    const deployment = join(input.directory, "deployment");
    mkdirSync(deployment, { recursive: true });
    mkdirSync(join(input.directory, "relay"));
    const config = join(deployment, "deployment.json");
    execFileSync(
      process.execPath,
      [
        join(repository, "services/sync-relay/dist/relay-deployment.js"),
        "initialize",
        "--config",
        config,
        "--database",
        join(input.directory, "relay", "sync-relay.sqlite"),
        "--continuity-directory",
        join(deployment, "history"),
      ],
      { env: shared, stdio: "pipe" },
    );
    const hostRoot = join(input.directory, "host-data");
    mkdirSync(hostRoot, { mode: 0o700 });
    const reader = installedReaderConfig(input.resources);
    if (!reader) throw new Error("The packaged app holds no Markdown reader for this system.");
    const engine = join(
      input.resources,
      "workspace-engine",
      process.platform === "win32" ? "dohc-workspace-engine.exe" : "dohc-workspace-engine",
    );
    const exchangeKey = randomBytes(32).toString("base64url");

    // The relay reaches itself through the public address before it reports ready, so the front starts first.
    await listen();
    const account = run("workspace-api", {
      WORKSPACE_API_PORT: String(PORTS.account),
      WORKSPACE_API_BASE_URL: origin,
      DOHC_WEB_ORIGIN: origin,
      DOHC_SERVER_RELAY_URL: origin,
      DOHC_SERVER_NAME: "Release check",
      DOHC_SERVER_NETWORK_ACCESS: "public",
      DOHC_AUTH_TRUSTED_PROXIES: "127.0.0.1",
      WORKSPACE_API_RELAY_URL: `http://127.0.0.1:${PORTS.relay}`,
    });
    await ready("workspace-api", PORTS.account, "/ready", account);
    const relay = run("sync-relay", {
      DOHC_RELAY_LINK_KEY: randomBytes(32).toString("base64url"),
      DOHC_RELAY_TRUSTED_PROXIES: "127.0.0.1",
      DOHC_RELAY_SHARE_WEB_URL: `http://127.0.0.1:${PORTS.shareWeb}`,
      DOHC_RELAY_EXCHANGE_KEY: exchangeKey,
      DOHC_RELAY_SHARE_WEB_ORIGIN: origin,
      SYNC_RELAY_AUTH_BASE_URL: origin,
      SYNC_RELAY_BIND: "127.0.0.1",
      SYNC_RELAY_PORT: String(PORTS.relay),
      DOHC_RELAY_DEPLOYMENT_CONFIG: config,
      DOHC_SELF_HOST_LIVE: "1",
      DOHC_RELAY_AUTOMATIONS: "1",
      DOHC_RELAY_ENGINE_API_MIN: "2",
      DOHC_RELAY_NAMED_LIVE_HOSTS: `${publicHost},127.0.0.1:${PORTS.relay}`,
      DOHC_RELAY_SERVICE_HOST_ROOT: realpathSync.native(hostRoot),
      DOHC_RELAY_ENGINE_EXECUTABLE: realpathSync.native(engine),
      DOHC_ENGINE_READER_CONFIG: reader,
      // The production relay caps the memory of its document reader with a Linux feature and won't start
      // elsewhere. Its test mode drops that cap. Test sign-in stays off, and every other setting is the same.
      ...(process.platform === "linux"
        ? {}
        : { NODE_ENV: "test", DOHC_RELAY_ALLOW_UNISOLATED_PROJECTION: "1" }),
      DOHC_RELAY_PUBLIC_ORIGIN: origin,
    });
    await ready("sync-relay", PORTS.relay, "/ready", relay);
    const shareWeb = run("share-web", {
      DOHC_SELF_HOST_LIVE: "1",
      DOHC_SHARE_WEB_RELAY_URL: `http://127.0.0.1:${PORTS.relay}`,
      DOHC_SHARE_WEB_AUTH_URL: `http://127.0.0.1:${PORTS.account}`,
      DOHC_SHARE_WEB_PUBLIC_ORIGIN: origin,
      DOHC_SHARE_WEB_PUBLIC_RELAY_URL: origin,
      DOHC_SHARE_WEB_INTERNAL_HOSTS: `127.0.0.1:${PORTS.shareWeb}`,
      DOHC_SHARE_WEB_PUBLIC_HOSTS: publicHost,
      DOHC_SHARE_WEB_RELAY_EXCHANGE_KEY: exchangeKey,
      DOHC_SHARE_WEB_TRUSTED_PROXIES: "127.0.0.1",
      DOHC_SHARE_WEB_BIND: "127.0.0.1",
      DOHC_SHARE_WEB_PORT: String(PORTS.shareWeb),
    });
    await ready("share-web", PORTS.shareWeb, "/s/", shareWeb);
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
  return {
    origin,
    mail: mail.messages,
    bearers,
    cut,
    restore: listen,
    output: () =>
      redact(
        [
          output,
          ...[...refused].map(
            ([what, { count, first, last }]) =>
              `${count} × ${what}, ${first.slice(11, 19)} to ${last.slice(11, 19)}`,
          ),
        ].join("\n"),
      ),
    close,
  };
}
