import type { Server } from "node:net";

// Every port dohc listens on at this computer's loopback, for as long as it listens. A web page on the canvas reaches a
// person's own dev servers on localhost, and never one of these.
const ports = new Map<number, number>();

/** Counts the port as dohc's until the returned function runs. */
export function registerInternalLoopbackPort(port: number): () => void {
  ports.set(port, (ports.get(port) ?? 0) + 1);
  let registered = true;
  return () => {
    if (!registered) return;
    registered = false;
    const count = (ports.get(port) ?? 1) - 1;
    if (count > 0) ports.set(port, count);
    else ports.delete(port);
  };
}

/** Counts the server's port as dohc's from when it listens until it closes. */
export function trackInternalLoopbackServer<T extends Pick<Server, "address" | "on" | "once">>(
  server: T,
): T {
  let release: (() => void) | undefined;
  server.on("listening", () => {
    const address = server.address();
    release?.();
    release =
      address && typeof address !== "string"
        ? registerInternalLoopbackPort(address.port)
        : undefined;
  });
  server.on("close", () => {
    release?.();
    release = undefined;
  });
  return server;
}

export function isInternalLoopbackPort(port: number): boolean {
  return ports.has(port);
}
