import { lookup as dnsLookup } from "node:dns/promises";
import { connect, createServer, isIP, type Socket } from "node:net";
import { isAllowedPublicHostname, isPublicInternetAddress } from "@dohc/service-http";
import { trackInternalLoopbackServer } from "./internalLoopbackPorts";

export interface AppNetworkAddress {
  address: string;
  family: number;
}
export type AppNetworkLookup = (hostname: string) => Promise<readonly AppNetworkAddress[]>;
export type AppNetworkConnect = (
  addresses: readonly AppNetworkAddress[],
  port: number,
  host: string,
) => Socket;
export type AppNetworkGuardOptions = (
  | {
      mode?: "app";
      /** Whether a 127.0.0.1 port is the app's own launch server, the one place on this computer it reaches. */
      ownPort(port: number): boolean;
    }
  | {
      /** A web page on the canvas also reaches this computer's servers on an explicit loopback name, except dohc's own. */
      mode: "browser";
      isInternalPort(port: number): boolean;
    }
) & {
  /** Whether public internet connections are permitted. False restricts the session to its own loopback server. */
  allowInternet?: boolean;
  lookup?: AppNetworkLookup;
  /** Opens the connection to addresses the guard already checked. */
  connect?: AppNetworkConnect;
};
export interface AppNetworkGuard {
  /** The proxy settings that send every connection of an app's session through this guard. */
  proxy: Electron.ProxyConfig;
  close(): Promise<void>;
}

const HANDSHAKE_MS = 30_000;

const systemLookup: AppNetworkLookup = (hostname) =>
  dnsLookup(hostname, { all: true, order: "verbatim" });

// Connects only to the addresses the guard checked: Node takes them from this lookup and never asks DNS again.
const connectChecked: AppNetworkConnect = (addresses, port, host) =>
  connect({
    host,
    port,
    autoSelectFamily: true,
    lookup: (_hostname, options, callback) => {
      const cb = callback as (...args: unknown[]) => void;
      if (options.all) cb(null, addresses);
      else cb(null, addresses[0]!.address, addresses[0]!.family);
    },
  });

// The only spellings of this computer a web page on the canvas reaches. 127.0.0.2, 0.0.0.0, ::, a mapped address and
// a name that resolves to loopback stay refused.
const V4: AppNetworkAddress = { address: "127.0.0.1", family: 4 };
const V6: AppNetworkAddress = { address: "::1", family: 6 };
const BROWSER_LOOPBACK = new Map([
  ["localhost", [V4, V6]],
  ["127.0.0.1", [V4]],
  ["::1", [V6]],
]);

/**
 * The addresses an app may connect to for this host and port, or null. An app reaches the public internet and its
 * own launch server, never another service on this computer or a private or local network. A name counts by every
 * address it resolves to, so one that resolves to a local address anywhere in its answer is refused. A web page on
 * the canvas also reaches this computer by an explicit loopback name, on any port dohc doesn't listen on.
 */
export async function appNetworkDestination(
  rawHost: string,
  port: number,
  options: AppNetworkGuardOptions,
): Promise<readonly AppNetworkAddress[] | null> {
  let host = rawHost.toLowerCase().replace(/^\[|\]$/gu, "");
  const family = isIP(host);
  if (options.mode === "browser") {
    // One spelling per address: 0:0:0:0:0:0:0:1 is ::1, and ::ffff:127.0.0.1 is not.
    if (family === 6) host = new URL(`http://[${host}]`).hostname.slice(1, -1);
    const loopback = BROWSER_LOOPBACK.get(host);
    if (loopback) return options.isInternalPort(port) ? null : loopback;
  } else if (host === "127.0.0.1" && options.ownPort(port)) return [{ address: host, family }];
  if (options.allowInternet === false) return null;
  if (family !== 0) return isPublicInternetAddress(host) ? [{ address: host, family }] : null;
  if (!isAllowedPublicHostname(host)) return null;
  const addresses = await (options.lookup ?? systemLookup)(host).catch(() => []);
  return addresses.length > 0 &&
    addresses.every(
      (row) => isPublicInternetAddress(row.address) && isIP(row.address) === row.family,
    )
    ? addresses
    : null;
}

/** A SOCKS5 proxy on 127.0.0.1 that opens only the connections appNetworkDestination allows. */
export async function startAppNetworkGuard(
  options: AppNetworkGuardOptions,
): Promise<AppNetworkGuard> {
  const open = new Set<Socket>();
  const track = (socket: Socket) => {
    open.add(socket);
    socket.once("close", () => open.delete(socket));
    socket.on("error", () => {});
  };
  const server = createServer((client) => {
    track(client);
    client.setTimeout(HANDSHAKE_MS, () => client.destroy());
    void serve(client, options, track).catch(() => client.destroy());
  });
  trackInternalLoopbackServer(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.unref();
  const address = server.address();
  if (!address || typeof address === "string") throw Error("The app network guard has no port.");
  return {
    // `<-loopback>` drops Chromium's own bypass for this computer, so the app's own server goes through the guard too.
    proxy: {
      mode: "fixed_servers",
      proxyRules: `socks5://127.0.0.1:${address.port}`,
      proxyBypassRules: "<-loopback>",
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of open) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

// RFC 1928, CONNECT with no authentication. Chromium sends a host name, so the guard resolves it.
async function serve(
  client: Socket,
  options: AppNetworkGuardOptions,
  track: (socket: Socket) => void,
): Promise<void> {
  const read = reader(client);
  const [version, count] = await read(2);
  if (version !== 5) return void client.destroy();
  if (!(await read(count!)).includes(0)) return void client.end(Buffer.from([5, 0xff]));
  client.write(Buffer.from([5, 0]));
  const [, command, , kind] = await read(4);
  const reply = (code: number) => Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
  let host: string;
  if (kind === 1) host = [...(await read(4))].join(".");
  else if (kind === 3) host = (await read((await read(1))[0]!)).toString("latin1");
  else if (kind === 4) {
    const bytes = await read(16);
    host = Array.from({ length: 8 }, (_, i) => bytes.readUInt16BE(i * 2).toString(16)).join(":");
  } else return void client.end(reply(8));
  const port = (await read(2)).readUInt16BE(0);
  if (command !== 1) return void client.end(reply(7));
  const addresses = await appNetworkDestination(host, port, options);
  if (client.destroyed) return;
  // 2: connection not allowed by ruleset.
  if (!addresses) return void client.end(reply(2));
  const upstream = (options.connect ?? connectChecked)(addresses, port, host);
  track(upstream);
  upstream.once("error", () => {
    if (!client.destroyed) client.end(reply(5));
  });
  upstream.once("connect", () => {
    if (client.destroyed) return void upstream.destroy();
    client.setTimeout(0);
    client.write(reply(0));
    const rest = read.rest();
    if (rest.length) upstream.write(rest);
    upstream.removeAllListeners("error");
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
    upstream.once("close", () => client.destroy());
    client.once("close", () => upstream.destroy());
    client.pipe(upstream);
    upstream.pipe(client);
  });
}

function reader(socket: Socket) {
  let buffered = Buffer.alloc(0);
  let waiting: { size: number; resolve(bytes: Buffer): void; reject(error: Error): void } | null =
    null;
  const settle = () => {
    if (!waiting || buffered.length < waiting.size) return;
    const { size, resolve } = waiting;
    waiting = null;
    const bytes = buffered.subarray(0, size);
    buffered = buffered.subarray(size);
    resolve(bytes);
  };
  const onData = (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    if (buffered.length > 1024) socket.destroy();
    settle();
  };
  const onEnd = () => {
    waiting?.reject(Error("The connection closed."));
    waiting = null;
  };
  socket.on("data", onData);
  socket.once("close", onEnd);
  const read = (size: number) =>
    new Promise<Buffer>((resolve, reject) => {
      if (socket.destroyed) return reject(Error("The connection closed."));
      waiting = { size, resolve, reject };
      settle();
    });
  /** Stops reading and returns what came after the handshake. */
  read.rest = () => {
    socket.off("data", onData);
    socket.off("close", onEnd);
    return buffered;
  };
  return read;
}

/**
 * Test builds only: `{"hosts":{"name":["address"]},"routes":{"address:port":localPort}}` answers DNS for the listed
 * names and sends a checked connection to a listed address to a server on this computer, so a test reaches a
 * stand-in for the internet without leaving it.
 */
export function appNetworkTestSeam(
  raw: string | undefined,
): { lookup: AppNetworkLookup; connect: AppNetworkConnect } | undefined {
  if (!raw) return undefined;
  const { hosts = {}, routes = {} } = JSON.parse(raw) as {
    hosts?: Record<string, string[]>;
    routes?: Record<string, number>;
  };
  return {
    lookup: async (hostname) =>
      hosts[hostname]?.map((address) => ({ address, family: isIP(address) })) ??
      systemLookup(hostname),
    connect: (addresses, port, host) => {
      const routed = addresses
        .map((row) => routes[`${row.address}:${port}`])
        .find((local) => local !== undefined);
      return routed === undefined
        ? connectChecked(addresses, port, host)
        : connect({ host: "127.0.0.1", port: routed });
    },
  };
}
