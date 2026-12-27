import { generateKeyPairSync } from "node:crypto";
import {
  createServer,
  type Http2Server,
  type IncomingHttpHeaders,
  type ServerHttp2Session,
} from "node:http2";
import type { AddressInfo } from "node:net";
import type { SyncRelayHandler } from "../server";
import { readApnsConfig } from "../pushConfig";
import {
  UnauthorizedError,
  type AccountSession,
  type ResolveAccountSession,
  type SessionKind,
} from "@dohc/workspace-auth/session";

export function bearerSessions(expiry: number) {
  const sessions = new Map<string, AccountSession>();
  const signIn = (
    credential: string,
    userId: string,
    clientKind: SessionKind = "phone",
    expiresAtMs = expiry,
  ) =>
    sessions.set(credential, {
      userId,
      sessionId: `session-${credential}`,
      expiresAtMs,
      clientKind,
    });
  const resolve: ResolveAccountSession = async (request) => {
    const credential = /^Bearer (\S+)$/u.exec(request.headers.get("authorization") ?? "")?.[1];
    const session = credential === undefined ? undefined : sessions.get(credential);
    if (!session) throw new UnauthorizedError();
    return session;
  };
  return { sessions, signIn, resolve };
}

export function pushCall(
  h: SyncRelayHandler,
  path: string,
  credential: string | null,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return h(
    new Request(`http://relay.test${path}`, {
      method,
      headers: {
        ...(credential === null ? {} : { authorization: `Bearer ${credential}` }),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

export const TOPIC = "com.example.phone";
const KEY_ID = "KEY1234567";
const TEAM_ID = "TEAM123456";
const KEY_PATH = "/run/secrets/apns-key.p8";
const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const PEM = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
export function testApnsConfig(environments: string) {
  return readApnsConfig(
    {
      DOHC_RELAY_APNS_TOPIC: TOPIC,
      DOHC_RELAY_APNS_ENVIRONMENTS: environments,
      DOHC_RELAY_APNS_KEY_FILE: KEY_PATH,
      DOHC_RELAY_APNS_KEY_ID: KEY_ID,
      DOHC_RELAY_APNS_TEAM_ID: TEAM_ID,
    },
    () => PEM,
  )!;
}

export { KEY_ID, TEAM_ID, KEY_PATH, PEM, keys };

export interface ApnsRequest {
  headers: IncomingHttpHeaders;
  body: string;
}
export interface ApnsAnswer {
  status: number;
  body?: Record<string, unknown>;
}

/** A local HTTP/2 stand-in for Apple. `answer` decides each response, and may wait. */
export async function fakeApns(cleanups: Array<() => Promise<void>>) {
  const requests: ApnsRequest[] = [];
  let answer: (request: ApnsRequest) => ApnsAnswer | Promise<ApnsAnswer> = () => ({
    status: 200,
  });
  const server: Http2Server = createServer();
  const sessions = new Set<ServerHttp2Session>();
  server.on("session", (session) => {
    sessions.add(session);
    session.on("close", () => sessions.delete(session));
  });
  server.on("stream", (stream, headers) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("error", () => {});
    stream.on("end", () => {
      const request = { headers, body: Buffer.concat(chunks).toString() };
      requests.push(request);
      void Promise.resolve(answer(request)).then((reply) => {
        if (stream.destroyed || stream.closed) return;
        stream.respond({ ":status": reply.status });
        stream.end(reply.body === undefined ? undefined : JSON.stringify(reply.body));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const session of sessions) session.destroy();
        server.close(() => resolve());
      }),
  );
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    answer(next: typeof answer) {
      answer = next;
    },
  };
}
