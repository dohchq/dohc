import { TokenBucketLimiter } from "@dohc/service-http";
import { UnauthorizedError } from "@dohc/workspace-auth/session";
import { createAccountFeedWaits } from "../accountFeed";
import { createAccountOperationRoute } from "../accountOperationRoutes";
import { createChatWakeWaits } from "../chatWakeRoutes";
import { DiscussionActivityHub } from "../discussionActivity";
import { hashRelayExchangeKey, verifyRelayExchangeKey } from "../linkSecurity";

type RouteOptions = Parameters<typeof createAccountOperationRoute>[0];

export function testAccountRoute(
  options: Omit<RouteOptions, "limiter" | "feedWaits" | "wakeWaits" | "runs"> & {
    limiter?: TokenBucketLimiter;
  },
) {
  const hub = new DiscussionActivityHub();
  return createAccountOperationRoute({
    limiter: new TokenBucketLimiter(1_000, 1_000, 4_096),
    ...options,
    feedWaits: createAccountFeedWaits(options.storage, hub),
    wakeWaits: createChatWakeWaits(options.storage, hub),
    runs: { read: () => ({ digest: "0".repeat(32), active: [] }) },
  });
}

const SHARE_WEB = "https://share.test";
const EXCHANGE_KEY = "k".repeat(43);

export const testBrowser = {
  origin: SHARE_WEB,
  hasExchangeKey: (request: Request) =>
    verifyRelayExchangeKey(
      request.headers.get("x-dohc-relay-exchange-key"),
      hashRelayExchangeKey(EXCHANGE_KEY),
    ),
};

export function browserHeaders(headers: Record<string, string>) {
  const sent = {
    cookie: "account=owner-1:browser-1:browser",
    origin: SHARE_WEB,
    "x-dohc-relay-exchange-key": EXCHANGE_KEY,
    "content-type": "application/json",
    ...headers,
  };
  return Object.fromEntries(Object.entries(sent).filter(([, value]) => value !== ""));
}

export function sessionFromMatch(match: RegExpExecArray | null) {
  if (!match) throw new UnauthorizedError();
  return {
    userId: match[1]!,
    sessionId: match[2]!,
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    clientKind: match[3] as "phone" | "desktop" | "browser",
  };
}
