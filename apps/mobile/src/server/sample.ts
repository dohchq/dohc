import { createServerClient, type OpenSocket, type ServerClient } from "./client";

// The sample build's server, in memory, behind the real client: the server's screens send it their requests and parse
// its answers as they would a server's, and open its live sockets. Anything it doesn't answer gets the server's 404.

/** A workspace op's result, by the op's name and arguments, or undefined for one the sample doesn't answer. */
export type SampleOps = (name: string, args: Readonly<Record<string, unknown>>) => unknown;

const OP = /^\/sync\/[^/]+\/ops\/([^/?]+)$/u;

export function createSampleClient(
  origin: string,
  ops: SampleOps,
  openSocket?: OpenSocket,
): ServerClient {
  return createServerClient({
    origin,
    token: "sample",
    signal: new AbortController().signal,
    ...(openSocket ? { openSocket } : {}),
    fetch: (url, init) => {
      const name = url.startsWith(origin) ? OP.exec(url.slice(origin.length))?.[1] : undefined;
      const args: unknown = init.body === undefined ? {} : JSON.parse(init.body);
      const result =
        name === undefined || init.method !== "POST"
          ? undefined
          : ops(name, args as Record<string, unknown>);
      const body =
        result === undefined
          ? { ok: false, code: "not_found" }
          : { ok: true, cursor: "0.0.0", result };
      return Promise.resolve({
        status: result === undefined ? 404 : 200,
        json: () => Promise.resolve(body),
      });
    },
  });
}
