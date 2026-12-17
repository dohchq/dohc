import { afterEach, expect, it } from "vitest";
import {
  collectBlockedDohcOrigins,
  isBlockedBrowserAutomationUrl,
  isDohcServerAddress,
} from "./dohcOrigins";
import { registerInternalLoopbackPort } from "./internalLoopbackPorts";

const unregister: (() => void)[] = [];
afterEach(() => {
  for (const release of unregister.splice(0)) release();
});

it("collects every server that holds this person's dohc sessions, by host and port", () => {
  const blocked = collectBlockedDohcOrigins({
    credentials: {
      serverUrl: "https://Self.Example./api/",
      relayUrl: "wss://relay.self.example/ws",
    },
    workspaces: [
      { remote: { serverUrl: "https://sync.example:8443/x" } },
      { pausedRemote: { serverUrl: "http://localhost:4100" } },
      { shareView: { relayUrl: "ws://share-relay.example:9000/r" } },
      {
        sharedChannels: [{ relayUrl: "https://channel.example", serverUrl: "https://chs.example" }],
        shareMounts: [{ relayUrl: "https://mount.example/m" }],
      },
      { remote: { serverUrl: "not a url" } },
      { remote: { serverUrl: "file:///srv/dohc" } },
    ],
  });
  const both = (host: string) => [`${host}:80`, `${host}:443`];
  expect([...blocked].sort()).toEqual(
    [
      ...both("self.example"),
      ...both("relay.self.example"),
      ...both("drive.dohc.computer"),
      "sync.example:8443",
      "[loopback]:4100",
      "share-relay.example:9000",
      ...both("channel.example"),
      ...both("chs.example"),
      ...both("mount.example"),
    ].sort(),
  );
  expect(collectBlockedDohcOrigins({ credentials: null, workspaces: [] })).toEqual(
    new Set(both("drive.dohc.computer")),
  );
});

it("blocks dohc servers by any scheme or name, dohc's own local ports and anything that is not a web page", () => {
  const blocked = collectBlockedDohcOrigins({
    credentials: { serverUrl: "https://self.example", relayUrl: "wss://relay.example:9443" },
    workspaces: [{ remote: { serverUrl: "http://127.0.0.1:4100" } }],
  });
  const port = 47_000 + Math.floor(Math.random() * 1_000);
  unregister.push(registerInternalLoopbackPort(port));
  const cases: [string, boolean][] = [
    ["https://self.example/login?next=/", true],
    ["https://SELF.example:443/", true],
    ["https://self.example./", true],
    ["http://self.example/", true],
    ["https://drive.dohc.computer/files", true],
    ["https://relay.example:9443/", true],
    ["http://relay.example:9443/", true],
    ["https://relay.example/", false],
    ["https://self.example.attacker.test/", false],
    ["https://self.example:8443/", false],
    ["http://localhost:4100/", true],
    ["http://[::1]:4100/", true],
    ["http://127.0.0.2:4100/", true],
    ["http://localhost:4101/", false],
    [`http://127.0.0.1:${port}/`, true],
    [`http://localhost:${port}/`, true],
    [`http://[::1]:${port}/`, true],
    [`http://example.com:${port}/`, false],
    ["http://127.0.0.1:3000/", false],
    ["https://example.com/", false],
    ["file:///etc/passwd", true],
    ["about:blank", true],
    ["javascript:alert(1)", true],
    ["chrome://settings", true],
    ["wss://example.com/", true],
    ["nonsense", true],
  ];
  for (const [url, expected] of cases)
    expect([url, isBlockedBrowserAutomationUrl(url, blocked)]).toEqual([url, expected]);
});

it("names a frame on a dohc server, including a blob: address one made, and nothing else", () => {
  const blocked = collectBlockedDohcOrigins({ workspaces: [] });
  const cases: [string, boolean][] = [
    ["https://drive.dohc.computer/files", true],
    ["https://drive.dohc.computer", true],
    ["blob:https://drive.dohc.computer/8a1e", true],
    ["https://example.com/", false],
    ["blob:https://example.com/8a1e", false],
    ["about:blank", false],
    ["about:srcdoc", false],
    ["data:text/html,hi", false],
    ["", false],
  ];
  for (const [url, expected] of cases)
    expect([url, isDohcServerAddress(url, blocked)]).toEqual([url, expected]);
});
