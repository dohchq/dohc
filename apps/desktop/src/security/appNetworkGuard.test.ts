import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  appNetworkTestSeam,
  startAppNetworkGuard,
  type AppNetworkAddress,
  type AppNetworkGuard,
} from "./appNetworkGuard";

const PUBLIC = "93.184.215.14";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

/** A server on this computer that answers "pong" and counts every connection it gets. */
async function target(host = "127.0.0.1", port = 0): Promise<{ port: number; hits: () => number }> {
  let hits = 0;
  const server: Server = createServer((socket) => {
    hits++;
    socket.end("pong");
  });
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
  return { port: (server.address() as AddressInfo).port, hits: () => hits };
}

async function guard(
  options: Parameters<typeof startAppNetworkGuard>[0],
): Promise<AppNetworkGuard> {
  const started = await startAppNetworkGuard(options);
  cleanups.push(started.close);
  return started;
}

type Address = { domain: string } | { ipv4: number[] } | { ipv6: number[] };
/** Asks the guard for a connection as Chromium does, and returns its reply code and what came back. */
async function socks(
  proxy: Electron.ProxyConfig,
  address: Address,
  port: number,
): Promise<{ code: number; body: string }> {
  const proxyPort = Number(/:(\d+)$/u.exec(proxy.proxyRules!)![1]);
  const socket: Socket = connect({ host: "127.0.0.1", port: proxyPort });
  let received = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => (received = Buffer.concat([received, chunk])));
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  socket.write(Buffer.from([5, 1, 0]));
  const target =
    "domain" in address
      ? [3, address.domain.length, ...Buffer.from(address.domain, "latin1")]
      : "ipv4" in address
        ? [1, ...address.ipv4]
        : [4, ...address.ipv6];
  socket.write(Buffer.from([5, 1, 0, ...target, port >> 8, port & 0xff]));
  await new Promise<void>((resolve) => socket.once("close", () => resolve()));
  // [5, 0] for the greeting, then the 10-byte reply, then the target's answer.
  return { code: received[3]!, body: received.subarray(12).toString() };
}

describe("startAppNetworkGuard", () => {
  it("refuses every address on this computer and on local networks, written any way", async () => {
    const local = await target();
    const connected: string[] = [];
    const { proxy } = await guard({
      ownPort: () => false,
      lookup: async () => {
        throw Error("A literal address needs no DNS.");
      },
      connect: (addresses) => {
        connected.push(addresses[0]!.address);
        return connect({ host: "127.0.0.1", port: local.port });
      },
    });
    expect(proxy).toEqual({
      mode: "fixed_servers",
      proxyRules: expect.stringMatching(/^socks5:\/\/127\.0\.0\.1:\d+$/u),
      proxyBypassRules: "<-loopback>",
    });
    const refused: Address[] = [
      { domain: "127.0.0.1" },
      { domain: "127.8.9.10" },
      { domain: "0.0.0.0" },
      { domain: "::1" },
      { domain: "[::1]" },
      { domain: "::ffff:7f00:1" },
      { domain: "::" },
      { domain: "10.1.2.3" },
      { domain: "172.16.0.1" },
      { domain: "172.31.255.254" },
      { domain: "192.168.1.1" },
      { domain: "169.254.169.254" },
      { domain: "100.64.0.1" },
      { domain: "fc00::1" },
      { domain: "fd12:3456::1" },
      { domain: "fe80::1" },
      { domain: "localhost" },
      { domain: "LOCALHOST" },
      { domain: "app.localhost" },
      { domain: "printer.local" },
      { domain: "router" },
      { ipv4: [127, 0, 0, 1] },
      { ipv4: [192, 168, 0, 10] },
      { ipv6: [...Array(15).fill(0), 1] },
      { ipv6: [0xfe, 0x80, ...Array(13).fill(0), 1] },
    ];
    for (const address of refused)
      expect(await socks(proxy, address, local.port), JSON.stringify(address)).toEqual({
        code: 2,
        body: "",
      });
    expect(connected).toEqual([]);
    expect(local.hits()).toBe(0);
  });

  it("refuses a name that resolves to an address on this computer or a local network", async () => {
    const local = await target();
    const answers: Record<string, AppNetworkAddress[]> = {
      "loopback.test": [{ address: "127.0.0.1", family: 4 }],
      "lan.test": [{ address: "192.168.1.20", family: 4 }],
      "v6.test": [{ address: "::1", family: 6 }],
      "ula.test": [{ address: "fd00::5", family: 6 }],
      // One local address anywhere in the answer is enough to refuse the name.
      "mixed.test": [
        { address: PUBLIC, family: 4 },
        { address: "10.0.0.7", family: 4 },
      ],
      "empty.test": [],
      // A family that doesn't match its address.
      "family.test": [{ address: PUBLIC, family: 6 }],
    };
    let connects = 0;
    const { proxy } = await guard({
      ownPort: () => false,
      lookup: async (hostname) => {
        if (hostname === "broken.test") throw Error("DNS failed");
        return answers[hostname] ?? [];
      },
      connect: () => {
        connects++;
        return connect({ host: "127.0.0.1", port: local.port });
      },
    });
    for (const domain of [...Object.keys(answers), "broken.test"])
      expect((await socks(proxy, { domain }, 80)).code, domain).toBe(2);
    expect(connects).toBe(0);
    expect(local.hits()).toBe(0);
  });

  it("connects a public address and a public name only to the addresses it checked", async () => {
    const stand = await target();
    let lookups = 0;
    const connected: { addresses: readonly AppNetworkAddress[]; port: number; host: string }[] = [];
    const { proxy } = await guard({
      ownPort: () => false,
      // A rebinding name: public the first time it's asked, this computer after that.
      lookup: async () =>
        lookups++ === 0 ? [{ address: PUBLIC, family: 4 }] : [{ address: "127.0.0.1", family: 4 }],
      connect: (addresses, port, host) => {
        connected.push({ addresses, port, host });
        return connect({ host: "127.0.0.1", port: stand.port });
      },
    });
    expect(await socks(proxy, { domain: "rebind.example" }, 443)).toEqual({
      code: 0,
      body: "pong",
    });
    expect(await socks(proxy, { ipv4: [93, 184, 215, 14] }, 80)).toEqual({ code: 0, body: "pong" });
    expect(await socks(proxy, { domain: "2606:4700::1111" }, 443)).toEqual({
      code: 0,
      body: "pong",
    });
    expect(lookups).toBe(1);
    expect(connected).toEqual([
      { addresses: [{ address: PUBLIC, family: 4 }], port: 443, host: "rebind.example" },
      { addresses: [{ address: PUBLIC, family: 4 }], port: 80, host: PUBLIC },
      {
        addresses: [{ address: "2606:4700::1111", family: 6 }],
        port: 443,
        host: "2606:4700::1111",
      },
    ]);
  });

  it("reaches the app's own launch server and no other port on this computer", async () => {
    const own = await target();
    const other = await target();
    const { proxy } = await guard({ ownPort: (port) => port === own.port });
    expect(await socks(proxy, { domain: "127.0.0.1" }, own.port)).toEqual({
      code: 0,
      body: "pong",
    });
    expect((await socks(proxy, { domain: "127.0.0.1" }, other.port)).code).toBe(2);
    // The launch server answers on 127.0.0.1 alone.
    expect((await socks(proxy, { domain: "localhost" }, own.port)).code).toBe(2);
    expect((await socks(proxy, { domain: "127.0.0.2" }, own.port)).code).toBe(2);
    expect(own.hits()).toBe(1);
    expect(other.hits()).toBe(0);
  });

  it("refuses commands other than CONNECT", async () => {
    const { proxy } = await guard({ ownPort: () => true });
    const proxyPort = Number(/:(\d+)$/u.exec(proxy.proxyRules!)![1]);
    const socket = connect({ host: "127.0.0.1", port: proxyPort });
    let received = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => (received = Buffer.concat([received, chunk])));
    socket.write(Buffer.from([5, 1, 0]));
    // BIND to 93.184.215.14:80.
    socket.write(Buffer.from([5, 2, 0, 1, 93, 184, 215, 14, 0, 80]));
    await new Promise<void>((resolve) => socket.once("close", () => resolve()));
    expect(received[3]).toBe(7);
  });
});

describe("startAppNetworkGuard in browser mode", () => {
  it("reaches a person's own servers on localhost, 127.0.0.1 and [::1], but never one of dohc's ports", async () => {
    const own = await target();
    const own6 = await target("::1", own.port);
    const internal = await target();
    const { proxy } = await guard({
      mode: "browser",
      isInternalPort: (port) => port === internal.port,
      lookup: async () => {
        throw Error("A loopback name needs no DNS.");
      },
    });
    const pong = { code: 0, body: "pong" };
    expect(await socks(proxy, { domain: "localhost" }, own.port)).toEqual(pong);
    expect(await socks(proxy, { domain: "LOCALHOST" }, own.port)).toEqual(pong);
    expect(await socks(proxy, { domain: "127.0.0.1" }, own.port)).toEqual(pong);
    expect(await socks(proxy, { ipv4: [127, 0, 0, 1] }, own.port)).toEqual(pong);
    expect(await socks(proxy, { domain: "[::1]" }, own.port)).toEqual(pong);
    expect(await socks(proxy, { domain: "0:0:0:0:0:0:0:1" }, own.port)).toEqual(pong);
    expect(await socks(proxy, { ipv6: [...Array(15).fill(0), 1] }, own.port)).toEqual(pong);
    expect(own.hits() + own6.hits()).toBe(7);
    expect(own6.hits()).toBeGreaterThanOrEqual(3);
    for (const address of [
      { domain: "localhost" },
      { domain: "127.0.0.1" },
      { ipv4: [127, 0, 0, 1] },
      { domain: "::1" },
      { ipv6: [...Array(15).fill(0), 1] },
    ] satisfies Address[])
      expect((await socks(proxy, address, internal.port)).code, JSON.stringify(address)).toBe(2);
    expect(internal.hits()).toBe(0);
  });

  it("refuses every other spelling of this computer and every local network", async () => {
    const local = await target();
    const connected: string[] = [];
    const { proxy } = await guard({
      mode: "browser",
      isInternalPort: () => false,
      lookup: async () => [],
      connect: (addresses) => {
        connected.push(addresses[0]!.address);
        return connect({ host: "127.0.0.1", port: local.port });
      },
    });
    const refused: Address[] = [
      { domain: "0.0.0.0" },
      { domain: "::" },
      { domain: "127.0.0.2" },
      { domain: "127.8.9.10" },
      { domain: "::ffff:127.0.0.1" },
      { domain: "::ffff:7f00:1" },
      { domain: "app.localhost" },
      { domain: "localhost." },
      { domain: "printer.local" },
      { domain: "router" },
      { domain: "10.1.2.3" },
      { domain: "192.168.1.1" },
      { domain: "169.254.169.254" },
      { domain: "100.64.0.1" },
      { domain: "fd12:3456::1" },
      { domain: "fe80::1" },
      { ipv4: [0, 0, 0, 0] },
      { ipv4: [127, 0, 0, 2] },
      { ipv6: Array(16).fill(0) },
      { ipv6: [...Array(10).fill(0), 0xff, 0xff, 127, 0, 0, 1] },
    ];
    for (const address of refused)
      expect((await socks(proxy, address, local.port)).code, JSON.stringify(address)).toBe(2);
    expect(connected).toEqual([]);
    expect(local.hits()).toBe(0);
  });

  it("refuses a name that resolves to this computer, a local network or cloud metadata", async () => {
    const answers: Record<string, AppNetworkAddress[]> = {
      "rebind.test": [{ address: "127.0.0.1", family: 4 }],
      "v6.test": [{ address: "::1", family: 6 }],
      "lan.test": [{ address: "192.168.1.20", family: 4 }],
      "metadata.test": [{ address: "169.254.169.254", family: 4 }],
      "cgnat.test": [{ address: "100.64.0.1", family: 4 }],
      "ula.test": [{ address: "fd00::5", family: 6 }],
      "link.test": [{ address: "fe80::1", family: 6 }],
      "mixed.test": [
        { address: PUBLIC, family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
    };
    let connects = 0;
    const { proxy } = await guard({
      mode: "browser",
      isInternalPort: () => false,
      lookup: async (hostname) => answers[hostname] ?? [],
      connect: () => {
        connects++;
        return connect({ host: "127.0.0.1", port: 9 });
      },
    });
    for (const domain of Object.keys(answers))
      expect((await socks(proxy, { domain }, 80)).code, domain).toBe(2);
    expect(connects).toBe(0);
  });

  it("connects a public name only to the public addresses it checked", async () => {
    const stand = await target();
    const connected: (readonly AppNetworkAddress[])[] = [];
    const { proxy } = await guard({
      mode: "browser",
      isInternalPort: () => false,
      lookup: async () => [{ address: PUBLIC, family: 4 }],
      connect: (addresses) => {
        connected.push(addresses);
        return connect({ host: "127.0.0.1", port: stand.port });
      },
    });
    expect(await socks(proxy, { domain: "example.com" }, 443)).toEqual({ code: 0, body: "pong" });
    expect(connected).toEqual([[{ address: PUBLIC, family: 4 }]]);
  });
});

describe("appNetworkTestSeam", () => {
  it("answers listed names and routes listed addresses to a server on this computer", async () => {
    const stand = await target();
    const seam = appNetworkTestSeam(
      JSON.stringify({
        hosts: { "public.test": [PUBLIC] },
        routes: { [`${PUBLIC}:80`]: stand.port },
      }),
    )!;
    expect(await seam.lookup("public.test")).toEqual([{ address: PUBLIC, family: 4 }]);
    const { proxy } = await guard({ ownPort: () => false, ...seam });
    expect(await socks(proxy, { domain: "public.test" }, 80)).toEqual({ code: 0, body: "pong" });
    expect(appNetworkTestSeam(undefined)).toBeUndefined();
  });
});
