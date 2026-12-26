import type { NamedLiveBrowserClientLimits } from "./namedLiveBrowserClient";
import { fromThisSite } from "./fetchSite";

export interface NamedClientOptions {
  relayUrl: string;
  publicOrigin: string;
  exchangeKey: string;
  limits: NamedLiveBrowserClientLimits;
  fetchRelay(request: Request): Promise<Response>;
}

export const cacheHeaders = { "cache-control": "private, no-store" };
export const refuse = () =>
  Response.json({ ok: false, error: "not found" }, { status: 404, headers: cacheHeaders });
export const unavailable = () => new Response(null, { status: 503, headers: cacheHeaders });
export const liveUnavailable = () =>
  Response.json({ ok: false, error: "unavailable" }, { status: 503, headers: cacheHeaders });
export const signedOut = () =>
  Response.json(
    { ok: false, error: "signed out", code: "signed_out" },
    { status: 401, headers: cacheHeaders },
  );
export const rateLimited = () =>
  Response.json(
    { ok: false, error: "too many requests", code: "share_access_rate_limited" },
    { status: 429, headers: cacheHeaders },
  );

/**
 * The door every account-cookie route shares. It decides whether a signed-in page on this server sent a request,
 * and builds the request that carries the person's account cookie on to the relay with this server's credentials.
 * Each route keeps its own path, method, answers, and the order it checks the cookie and its pool in.
 */
export function createAccountDoor(
  options: { relayUrl: string; publicOrigin: string; exchangeKey: string },
  invalid: string,
) {
  const origin = new URL(options.publicOrigin);
  if (
    origin.protocol !== "https:" ||
    origin.origin !== options.publicOrigin ||
    options.exchangeKey.length < 32
  )
    throw new TypeError(invalid);
  return {
    /** Not cancelled, for this host, not from another site, and writes are from this origin with no query. Only uploads accept raw bytes. */
    admits(request: Request, body: "json" | "upload" = "json"): boolean {
      if (
        request.signal.aborted ||
        request.headers.get("host") !== origin.host ||
        !fromThisSite(request)
      )
        return false;
      return (
        request.method === "GET" ||
        (!new URL(request.url).search &&
          request.headers.get("origin") === options.publicOrigin &&
          (body === "upload" ||
            request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ===
              "application/json"))
      );
    },
    /** A relay request that never follows a redirect. A body is JSON. An owner's page also names its workspace. */
    relayRequest(
      path: string,
      init: {
        method: "GET" | "POST";
        signal: AbortSignal;
        cookie: string;
        body?: string;
        authorization?: string;
      },
    ): Request {
      return new Request(new URL(path, options.relayUrl), {
        method: init.method,
        redirect: "manual",
        signal: init.signal,
        ...(init.body === undefined ? {} : { body: init.body }),
        headers: {
          ...(init.authorization === undefined ? {} : { authorization: init.authorization }),
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
          cookie: init.cookie,
          origin: options.publicOrigin,
          "x-dohc-relay-exchange-key": options.exchangeKey,
        },
      });
    },
  };
}

/**
 * Bounds one client's relay calls. Browser cancellation refuses; deadlines and connection failures use `unavailable()`.
 * The slot and relay body stay owned until the work ends.
 */
export function createNamedRelayCalls<T = Response>(options: {
  maxPending: number;
  timeoutMs: number;
  refuse(): T;
  unavailable(): T;
  fetchRelay(request: Request): Promise<Response>;
}) {
  let pending = 0;
  return {
    get full() {
      return pending >= options.maxPending;
    },
    run(
      request: Request,
      work: (signal: AbortSignal, relay: (input: Request) => Promise<Response>) => Promise<T>,
      timeoutMs = options.timeoutMs,
    ): Promise<T> {
      pending++;
      const controller = new AbortController(),
        abort = () => {
          clearTimeout(timer);
          controller.abort();
        };
      const { unavailable } = options;
      const cancelledResponse = () => (request.signal.aborted ? options.refuse() : unavailable());
      const cancelled = new Promise<T>((resolve) =>
        controller.signal.addEventListener("abort", () => resolve(cancelledResponse()), {
          once: true,
        }),
      );
      const timer = setTimeout(abort, timeoutMs);
      request.signal.addEventListener("abort", abort, { once: true });
      if (request.signal.aborted) abort();
      let upstream: Response | undefined,
        relayFailed = false;
      const relay = async (input: Request) => {
        try {
          upstream = await options.fetchRelay(input);
        } catch (error) {
          relayFailed = true;
          throw error;
        }
        controller.signal.throwIfAborted();
        return upstream;
      };
      const completed = (async () => {
        try {
          return await work(controller.signal, relay);
        } catch {
          return controller.signal.aborted
            ? cancelledResponse()
            : relayFailed
              ? unavailable()
              : options.refuse();
        } finally {
          await upstream?.body?.cancel().catch(() => {});
          pending--;
          clearTimeout(timer);
          request.signal.removeEventListener("abort", abort);
        }
      })();
      return Promise.race([completed, cancelled]);
    },
  };
}
