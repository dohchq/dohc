import { forwardedLiveClose } from "@dohc/live-session-contract/live-connection";
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { WebSocket } from "ws";
import { readBoundedBytes, readBoundedJson } from "@dohc/service-http";
import { parseLiveUpdateIdentifier } from "@dohc/live-session-contract/live-update-admission";
import { parseLiveTicketToken } from "@dohc/live-session-contract/live-ticket";
import type { LinkBrowserMaterial } from "./server";
import type { LiveGatewayOptions, LiveGatewaySession, LiveGatewayHostRoute } from "./liveGateway";
import {
  parseNamedLiveBrowserClientLimits,
  type NamedLiveBrowserClientLimits,
} from "./namedLiveBrowserClient";
import {
  parseNamedLiveBrowserLimits,
  type NamedLiveBrowserLimits,
} from "@dohc/ydoc-projection/named-live-browser-transport";
import { isSessionDiscriminator } from "./sessionDiscriminator";
import {
  LINK_REFUSALS,
  linkRefusalBody,
  parseLinkRefusal,
} from "@dohc/security-contract/link-refusal";
import { fromThisSite } from "./fetchSite";

export type HostReceive = Parameters<LiveGatewayOptions["openHostRoute"]>[2];
/** The credential headers one relay call carries, and a renewed viewer cookie to pass on. */
type RelayCredential = { headers: Record<string, string>; setCookie: string | null };

/** A connected agent's live document access, with its own token on every relay call. */
export interface LinkLiveAgentAccess {
  document(path: string, signal: AbortSignal): Promise<Response>;
  ticket(objectId: string, signal: AbortSignal): Promise<Response>;
  open(
    ticketToken: string,
    signal: AbortSignal,
    receive: HostReceive,
  ): Promise<LiveGatewayHostRoute | null>;
}

const exact = (value: unknown, keys: string): value is Record<string, unknown> =>
  !!value &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).sort().join() === keys;
async function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal,
  refusal: () => T,
): Promise<T> {
  let abort!: () => void;
  const cancelled = new Promise<T>((resolve) => {
    abort = () => resolve(refusal());
    signal.addEventListener("abort", abort, { once: true });
  });
  if (signal.aborted) abort();
  try {
    return await Promise.race([work, cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
function browserRequest(
  request: IncomingMessage,
  origin: string,
  signal: AbortSignal,
): Request | null {
  const cookies: string[] = [];
  for (let i = 0; i < request.rawHeaders.length; i += 2)
    if (request.rawHeaders[i]!.toLowerCase() === "cookie") cookies.push(request.rawHeaders[i + 1]!);
  return cookies.length === 1
    ? new Request(new URL("/api/live/link", origin), {
        signal,
        headers: { cookie: cookies[0]!, host: new URL(origin).host, origin },
      })
    : null;
}
/** Opens a live socket at the relay's `url` with a ticket, paused once open, or null when refused or cancelled. */
export function openLiveSocket(
  url: URL,
  ticketToken: string,
  headers: Record<string, string>,
  handshakeTimeout: number,
  signal: AbortSignal,
  receive: HostReceive,
): Promise<LiveGatewayHostRoute | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise<LiveGatewayHostRoute | null>((done) => {
    const target = new URL(url);
    target.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const invalidated = new AbortController();
    let socket: WebSocket | undefined,
      settled = false;
    const finish = (value: LiveGatewayHostRoute | null) => {
      if (!settled) {
        settled = true;
        done(value);
      }
    };
    const stop = () => {
      invalidated.abort();
      socket?.terminate();
      finish(null);
    };
    try {
      socket = new WebSocket(target, ["dohc-live-v1", `dohc-live-ticket.${ticketToken}`], {
        ...receive,
        followRedirects: false,
        handshakeTimeout,
        headers,
      });
      socket.on("error", stop);
      socket.once("close", (code, reason) => {
        if (!forwardedLiveClose(code, reason.toString())) invalidated.abort();
        signal.removeEventListener("abort", stop);
        finish(null);
      });
      socket.once("unexpected-response", (_request, response) => {
        response.destroy();
        stop();
      });
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) {
        stop();
        return;
      }
      socket.once("open", () => {
        socket!.pause();
        if (signal.aborted || socket!.protocol !== "dohc-live-v1" || socket!.extensions) {
          stop();
          return;
        }
        finish({ socket: socket!, invalidated: invalidated.signal });
      });
    } catch {
      stop();
    }
  });
}
const isObjectId = (value: unknown) => {
  try {
    return !!parseLiveUpdateIdentifier(value);
  } catch {
    return false;
  }
};
// Only what a live request is: its session, and a document path or an object.
const liveInput = (document: boolean, body: unknown): body is Record<string, unknown> =>
  exact(body, document ? "discriminator,path" : "discriminator,objectId") &&
  typeof body.discriminator === "string" &&
  isSessionDiscriminator(body.discriminator) &&
  (document
    ? typeof body.path === "string" && body.path.length <= 1024 && /\.md$/i.test(body.path)
    : isObjectId(body.objectId));

/** Viewer credentials stay in protected cookies and private relay requests. */
export function createLinkLiveClient(options: {
  relayUrl: string;
  publicOrigin: string;
  exchangeKey: string;
  limits: NamedLiveBrowserClientLimits;
  browserLimits: NamedLiveBrowserLimits;
  resolveMaterial(
    discriminator: string,
    cookie: string | null,
    signal: AbortSignal,
  ): Promise<LinkBrowserMaterial>;
  /** Whether these cookies hold a current viewer session for any link. */
  holdsSession?(cookie: string | null): boolean;
  fetchRelay(request: Request): Promise<Response>;
}) {
  const limits = parseNamedLiveBrowserClientLimits(options.limits),
    browserLimits = parseNamedLiveBrowserLimits(options.browserLimits);
  const relay = new URL(options.relayUrl),
    origin = new URL(options.publicOrigin);
  if (
    origin.protocol !== "https:" ||
    origin.origin !== options.publicOrigin ||
    options.exchangeKey.length < 32 ||
    !["http:", "https:"].includes(relay.protocol) ||
    relay.username ||
    relay.password ||
    relay.search ||
    relay.hash
  )
    throw new TypeError("Invalid link live configuration.");
  const refused = () =>
    Response.json(
      { ok: false, error: "not found" },
      { status: 404, headers: { "cache-control": "private, no-store" } },
    );
  // A link page tries again on a 503 and stops on a 404. Only a viewer whose session this
  // server holds learns that the servers are busy; anyone else gets the 404 in every state.
  const unavailable = () =>
    Response.json(linkRefusalBody("link_live_unavailable"), {
      status: LINK_REFUSALS.link_live_unavailable.status,
      headers: { "cache-control": "private, no-store" },
    });
  let pending = 0;
  async function holder(
    discriminator: string,
    cookie: string | null,
    signal: AbortSignal,
  ): Promise<RelayCredential | "unavailable" | null> {
    const material = await options.resolveMaterial(discriminator, cookie, signal);
    signal.throwIfAborted();
    if (!material.ok) return material.status === 503 ? "unavailable" : null;
    return {
      setCookie: material.setCookie,
      headers: {
        authorization: `LinkCapability ${material.capabilityToken}`,
        "x-dohc-link-profile-secret": material.profileSecret,
      },
    };
  }
  async function relayRequest(
    credential: RelayCredential | "unavailable" | null,
    path: string,
    body: unknown,
    signal: AbortSignal,
    state = false,
  ) {
    if (!credential) return null;
    if (credential === "unavailable") return credential;
    const encoded = JSON.stringify(body);
    if (Buffer.byteLength(encoded) > limits.maxRequestBytes) return null;
    const response = await options.fetchRelay(
      new Request(new URL(path, relay), {
        method: "POST",
        redirect: "manual",
        signal,
        body: encoded,
        headers: {
          "content-type": "application/json",
          ...credential.headers,
          origin: options.publicOrigin,
          "x-dohc-relay-exchange-key": options.exchangeKey,
        },
      }),
    );
    try {
      signal.throwIfAborted();
      if (response.redirected || response.headers.has("location")) return null;
      const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      // A note its host doesn't hold awake has no early state. A note it holds comes as its socket's opening sync.
      if (state && response.status === 204) return { value: null, setCookie: credential.setCookie };
      if (state && response.status === 200 && type === "application/octet-stream")
        return {
          // A state larger than the page takes, or one whose body fails to arrive, is no state: the page opens the
          // note as it would without one.
          value: await readBoundedBytes(
            response,
            browserLimits.provider.frames.receive.maxSyncBytes,
            signal,
          ).catch(() => null),
          headers: response.headers,
          setCookie: credential.setCookie,
        };
      // A proxy in front of a stopped relay answers with its own page.
      if (type !== "application/json") return response.status >= 500 ? "unavailable" : null;
      const value = await readBoundedJson(response, limits.maxResponseBytes, signal);
      if (response.status !== 200) {
        const code = parseLinkRefusal(value, response.status);
        if (code)
          return {
            refusal: Response.json(linkRefusalBody(code), {
              status: response.status,
              headers: { "cache-control": "private, no-store" },
            }),
          };
        return response.status >= 500 ? "unavailable" : null;
      }
      return { value: state ? null : value, setCookie: credential.setCookie };
    } finally {
      await response.body?.cancel().catch(() => {});
    }
  }
  // One admission for every live request, from a viewer or an agent. A full queue, a timeout
  // or a failure is the servers' state, which only a viewer with a session here learns.
  function admitted(
    parent: AbortSignal,
    holdsSession: boolean,
    run: (signal: AbortSignal) => Promise<Response>,
  ): Promise<Response> {
    const busy = () => (holdsSession && !parent.aborted ? unavailable() : refused());
    if (parent.aborted || pending >= limits.maxPendingRequests) return Promise.resolve(busy());
    pending++;
    const signal = AbortSignal.any([parent, AbortSignal.timeout(limits.timeoutMs)]);
    const work = (async () => {
      try {
        return await run(signal);
      } catch {
        return busy();
      } finally {
        pending--;
      }
    })();
    // A transport that ignores cancellation keeps its admission slot until it settles.
    return untilAborted(work, signal, busy);
  }
  async function answer(
    document: boolean,
    body: Record<string, unknown>,
    credential: RelayCredential | "unavailable" | null,
    signal: AbortSignal,
    viewer: boolean,
  ): Promise<Response> {
    const result = await relayRequest(
      credential,
      document ? "/sync/live/link-document" : "/sync/live/link-tickets",
      body,
      signal,
    );
    if (!result) return refused();
    // A viewer's credential came from its session here; an agent's token is not checked here.
    if (result === "unavailable") return viewer ? unavailable() : refused();
    if (result.refusal) return result.refusal;
    let output: unknown;
    if (document) {
      if (!exact(result.value, "objectId")) return refused();
      output = {
        objectId: parseLiveUpdateIdentifier(result.value.objectId),
        limits: browserLimits,
      };
    } else {
      if (
        !exact(result.value, "expiresAtMs,publicPrincipalId,token") ||
        typeof result.value.expiresAtMs !== "number" ||
        !Number.isSafeInteger(result.value.expiresAtMs) ||
        result.value.expiresAtMs <= Date.now()
      )
        return refused();
      parseLiveTicketToken(result.value.token);
      parseLiveUpdateIdentifier(result.value.publicPrincipalId);
      output = result.value;
    }
    signal.throwIfAborted();
    const encoded = JSON.stringify(output);
    if (Buffer.byteLength(encoded) > browserLimits.maxHttpResponseBytes) return refused();
    return new Response(encoded, {
      headers: {
        "content-type": "application/json",
        "cache-control": "private, no-store",
        ...(result.setCookie ? { "set-cookie": result.setCookie } : {}),
      },
    });
  }
  // The early state a viewer's page shows before its socket opens. Agents read a note through its socket.
  async function answerState(
    body: Record<string, unknown>,
    credential: RelayCredential | "unavailable" | null,
    signal: AbortSignal,
  ): Promise<Response> {
    const result = await relayRequest(
      credential,
      "/sync/live/link-document-state",
      body,
      signal,
      true,
    );
    if (!result) return refused();
    if (result === "unavailable") return unavailable();
    if (result.refusal) return result.refusal;
    const headers = {
      "cache-control": "private, no-store",
      ...(result.setCookie ? { "set-cookie": result.setCookie } : {}),
    };
    // Anything but a whole state is no state, so a page never retries for one.
    const objectId = result.headers?.get("x-dohc-live-object-id") ?? "",
      through = result.headers?.get("x-dohc-live-applied-through") ?? "";
    if (
      !result.value ||
      !/^\d+$/.test(through) ||
      !Number.isSafeInteger(Number(through)) ||
      !isObjectId(objectId)
    )
      return new Response(null, { status: 204, headers });
    signal.throwIfAborted();
    return new Response(Buffer.from(result.value as Uint8Array), {
      headers: {
        ...headers,
        "content-type": "application/octet-stream",
        "x-dohc-live-object-id": objectId,
        "x-dohc-live-applied-through": through,
      },
    });
  }
  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url),
      state = url.pathname === "/api/live/link-document-state",
      document = state || url.pathname === "/api/live/link-document";
    if (
      (!document && url.pathname !== "/api/live/link-ticket") ||
      url.search ||
      request.method !== "POST" ||
      request.headers.get("host") !== origin.host ||
      request.headers.get("origin") !== options.publicOrigin ||
      !fromThisSite(request) ||
      request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
        "application/json"
    )
      return refused();
    const cookie = request.headers.get("cookie");
    return admitted(request.signal, options.holdsSession?.(cookie) ?? false, async (signal) => {
      // A body that isn't JSON is refused. One still arriving at the timeout is answered as busy.
      const body = await readBoundedJson(request, limits.maxRequestBytes, signal).catch(() => null);
      if (!liveInput(document, body)) return refused();
      const credential = await holder(String(body.discriminator), cookie, signal);
      return state
        ? answerState(body, credential, signal)
        : answer(document, body, credential, signal, true);
    });
  }
  const resolveSession: LiveGatewayOptions["resolveSession"] = async (
    incoming,
    discriminator,
    signal,
  ): Promise<LiveGatewaySession | null> => {
    const request = browserRequest(incoming, options.publicOrigin, signal);
    if (!request || pending >= limits.maxPendingRequests) return null;
    pending++;
    const work = (async (): Promise<LiveGatewaySession | null> => {
      try {
        const result = await relayRequest(
          await holder(discriminator, request.headers.get("cookie"), signal),
          "/sync/live/link-session",
          { discriminator },
          signal,
        );
        if (
          !result ||
          result === "unavailable" ||
          "refusal" in result ||
          !exact(result.value, "grantId,kind,principalId,sessionId,shareId,workspaceId") ||
          result.value.kind !== "link"
        )
          return null;
        const value = result.value;
        return {
          kind: "link",
          workspaceId: parseLiveUpdateIdentifier(value.workspaceId),
          shareId: parseLiveUpdateIdentifier(value.shareId),
          grantId: parseLiveUpdateIdentifier(value.grantId),
          principalId: parseLiveUpdateIdentifier(value.principalId),
          sessionId: parseLiveUpdateIdentifier(value.sessionId),
        };
      } catch {
        return null;
      } finally {
        pending--;
      }
    })();
    return untilAborted(work, signal, () => null);
  };
  const openHostRoute: LiveGatewayOptions["openHostRoute"] = async (input, signal, receive) => {
    const request = browserRequest(input.request, options.publicOrigin, signal);
    if (!request) return null;
    const credential = await holder(
      input.discriminator,
      request.headers.get("cookie"),
      signal,
    ).catch(() => null);
    return openRoute(
      credential === "unavailable" ? null : credential,
      input.discriminator,
      input.ticketToken,
      signal,
      receive,
    );
  };
  function openRoute(
    credential: RelayCredential | null,
    discriminator: string,
    ticketToken: string,
    signal: AbortSignal,
    receive: HostReceive,
  ) {
    if (!credential) return Promise.resolve(null);
    const url = new URL("/sync/live/link", relay);
    url.searchParams.set("session", discriminator);
    return openLiveSocket(
      url,
      ticketToken,
      {
        origin: options.publicOrigin,
        ...credential.headers,
        "x-dohc-relay-exchange-key": options.exchangeKey,
      },
      limits.timeoutMs,
      signal,
      receive,
    );
  }
  /**
   * An agent's live access through its MCP request. The token and address go
   * on every relay call and socket, as on its other link routes, and the
   * session name comes from the address, so it is the same on every request.
   */
  function agent(input: { accessToken: string; resource: string }): LinkLiveAgentAccess {
    const discriminator = createHash("sha256")
      .update(input.resource)
      .digest("base64url")
      .slice(0, 12);
    const credential: RelayCredential = {
      setCookie: null,
      headers: {
        authorization: `DohcAgent ${input.accessToken}`,
        "x-dohc-agent-resource": input.resource,
      },
    };
    const call = (document: boolean, body: Record<string, unknown>, signal: AbortSignal) =>
      admitted(signal, false, async (admittedSignal) =>
        liveInput(document, body)
          ? answer(document, body, credential, admittedSignal, false)
          : refused(),
      );
    return {
      document: (path, signal) => call(true, { discriminator, path }, signal),
      ticket: (objectId, signal) => call(false, { discriminator, objectId }, signal),
      open: (ticketToken, signal, receive) =>
        openRoute(credential, discriminator, ticketToken, signal, receive),
    };
  }
  /**
   * A direct share-link MCP session's live access, using its link capability
   * and per-session profile secret just like a link viewer.
   */
  function direct(input: {
    capabilityToken: () => string;
    profileSecret: string;
    discriminator: string;
  }): LinkLiveAgentAccess {
    const credential = (): RelayCredential => ({
      setCookie: null,
      headers: {
        authorization: `LinkCapability ${input.capabilityToken()}`,
        "x-dohc-link-profile-secret": input.profileSecret,
      },
    });
    const call = (document: boolean, body: Record<string, unknown>, signal: AbortSignal) =>
      admitted(signal, false, async (admittedSignal) =>
        liveInput(document, body)
          ? answer(document, body, credential(), admittedSignal, false)
          : refused(),
      );
    return {
      document: (path, signal) => call(true, { discriminator: input.discriminator, path }, signal),
      ticket: (objectId, signal) =>
        call(false, { discriminator: input.discriminator, objectId }, signal),
      open: (ticketToken, signal, receive) =>
        openRoute(credential(), input.discriminator, ticketToken, signal, receive),
    };
  }
  return { handle, resolveSession, openHostRoute, agent, direct };
}
