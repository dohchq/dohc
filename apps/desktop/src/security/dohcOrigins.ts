import { DRIVE_SERVER_ORIGIN } from "../workspaces/cloudConfiguration";
import { isInternalLoopbackPort } from "./internalLoopbackPorts";
import { isLoopbackHostname } from "./loopback";

// Servers that hold this person's dohc sessions. An agent driving a canvas browser never sees or touches them.
type Server = { serverUrl?: string | undefined; relayUrl?: string | undefined };
export type DohcOriginSources = {
  credentials?: Server | null | undefined;
  workspaces: readonly {
    remote?: Server | undefined;
    pausedRemote?: Server | undefined;
    shareView?: Server | undefined;
    sharedChannels?: readonly Server[] | undefined;
    shareMounts?: readonly Server[] | undefined;
  }[];
};

const SERVER_SCHEMES = new Set(["http:", "https:", "ws:", "wss:"]);
// A server is its host and port, whatever the scheme: wss://relay.example and http://relay.example. reach the same
// machine. Every name for this computer is one host.
const host = (url: URL) => {
  const name = url.hostname.replace(/\.+$/u, "");
  return isLoopbackHostname(name) ? "[loopback]" : name;
};
const parse = (raw: string, schemes: ReadonlySet<string>) => {
  const url = URL.parse(raw);
  return url && schemes.has(url.protocol) && url.hostname ? url : null;
};

/** Every server's host and port, as `host:port`. A server on its scheme's default port is blocked on 80 and 443. */
export function collectBlockedDohcOrigins(sources: DohcOriginSources): ReadonlySet<string> {
  const servers: (Server | null | undefined)[] = [
    sources.credentials,
    { serverUrl: DRIVE_SERVER_ORIGIN },
  ];
  for (const workspace of sources.workspaces)
    servers.push(
      workspace.remote,
      workspace.pausedRemote,
      workspace.shareView,
      ...(workspace.sharedChannels ?? []),
      ...(workspace.shareMounts ?? []),
    );
  const blocked = new Set<string>();
  for (const server of servers)
    for (const raw of [server?.serverUrl, server?.relayUrl]) {
      const url = raw ? parse(raw, SERVER_SCHEMES) : null;
      if (url)
        for (const port of url.port ? [url.port] : ["80", "443"])
          blocked.add(`${host(url)}:${port}`);
    }
  return blocked;
}

/** True for a frame or request on a dohc server, including a blob: address one made. */
export function isDohcServerAddress(raw: string, blocked: ReadonlySet<string>): boolean {
  const url = raw.replace(/^blob:/iu, "");
  return /^https?:/iu.test(url) && isBlockedBrowserAutomationUrl(url, blocked);
}

const PAGE_SCHEMES = new Set(["http:", "https:"]);
/** True for a dohc server, a port dohc itself listens on, and anything that is not a web page. */
export function isBlockedBrowserAutomationUrl(raw: string, blocked: ReadonlySet<string>): boolean {
  const url = parse(raw, PAGE_SCHEMES);
  if (!url) return true;
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  return (
    blocked.has(`${host(url)}:${port}`) ||
    (host(url) === "[loopback]" && isInternalLoopbackPort(port))
  );
}
