import type { WebContents } from "electron";

/** One DevTools session on a page, shared by every agent call on it, and the errors it heard there lately. */
export type DebuggerLease = {
  refs: number;
  ready: Promise<unknown>;
  timer?: NodeJS.Timeout;
  console: string[];
  network: string[];
  /** Requests still loading, by id. */
  requests: Map<string, string>;
  quietSince: number;
  dispose(): void;
};

type Thrown = { text?: string; exception?: { description?: string } };
const keep = (list: string[], item: string) => {
  list.push(item.slice(0, 500));
  if (list.length > 20) list.shift();
};

/**
 * Attaches DevTools to a page, unless the person has it open. A page or any frame in it setting out for a dohc
 * server ends the lease and what it heard, as do DevTools taking over and the page closing.
 */
export function leaseDebugger(
  guest: WebContents,
  leases: Map<WebContents, DebuggerLease>,
  onServer: (url: string) => boolean,
): DebuggerLease {
  const existing = leases.get(guest);
  if (existing) return existing;
  const refuse = Error("Close DevTools on this page before automating it.");
  if (guest.isDevToolsOpened() || guest.debugger.isAttached()) throw refuse;
  try {
    guest.debugger.attach("1.3");
  } catch {
    throw refuse;
  }
  const message = (_event: unknown, method: string, params: Record<string, unknown>) => {
    if (onServer(guest.getURL())) return dispose();
    const id = String(params.requestId);
    if (method.startsWith("Network.")) held.quietSince = Date.now();
    const level = String(params.type);
    if (method === "Runtime.consoleAPICalled" && /^(error|warning|assert)$/u.test(level)) {
      const args = (params.args ?? []) as { value?: unknown; description?: string }[];
      const line = args.map((arg) => String(arg.value ?? arg.description ?? "")).join(" ");
      keep(held.console, `${level}: ${line}`);
    } else if (method === "Runtime.exceptionThrown") {
      const thrown = params.exceptionDetails as Thrown;
      keep(held.console, `error: ${thrown.exception?.description ?? thrown.text ?? ""}`);
    } else if (method === "Network.requestWillBeSent" && held.requests.size < 1_000)
      held.requests.set(id, (params.request as { url: string }).url);
    else if (method === "Network.responseReceived") {
      const { status, url } = params.response as { url: string; status: number };
      if (status >= 400 && !onServer(url)) keep(held.network, `${status} ${url}`);
    }
    const url = held.requests.get(id);
    if (method === "Network.loadingFailed" && url && !params.canceled && !onServer(url))
      keep(held.network, `${String(params.errorText)} ${url}`);
    if (method === "Network.loadingFinished" || method === "Network.loadingFailed")
      held.requests.delete(id);
  };
  const leave = (event: unknown, url?: unknown) => {
    const to = (event as { url?: unknown }).url ?? url;
    if ((typeof to === "string" && onServer(to)) || onServer(guest.getURL())) dispose();
  };
  const navigations = [
    "will-navigate",
    "will-redirect",
    "will-frame-navigate",
    "did-start-navigation",
    "did-navigate",
  ];
  const dispose = () => {
    if (leases.get(guest) !== held) return;
    leases.delete(guest);
    clearTimeout(held.timer);
    guest.debugger.off("message", message).off("detach", dispose);
    guest.off("destroyed", dispose);
    for (const name of navigations) guest.off(name as "did-navigate", leave);
    if (!guest.isDestroyed() && guest.debugger.isAttached()) guest.debugger.detach();
  };
  const enable = (domain: string) =>
    guest.debugger.sendCommand(`${domain}.enable`).catch(() => undefined);
  const held: DebuggerLease = {
    refs: 0,
    ready: Promise.all([enable("Runtime"), enable("Network")]),
    console: [],
    network: [],
    requests: new Map(),
    quietSince: Date.now(),
    dispose,
  };
  leases.set(guest, held);
  guest.debugger.on("message", message).on("detach", dispose);
  guest.once("destroyed", dispose);
  for (const name of navigations) guest.on(name as "did-navigate", leave);
  return held;
}
