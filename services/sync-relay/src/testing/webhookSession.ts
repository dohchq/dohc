import { UnauthorizedError, type ResolveAccountSession } from "@dohc/workspace-auth/session";

export const resolveWebhookTestSession: ResolveAccountSession = async (req) => {
  const match = /^Bearer (user|browser|phone):([^ ]+)$/u.exec(
    req.headers.get("authorization") ?? "",
  );
  if (!match) throw new UnauthorizedError();
  const kind = match[1] === "browser" ? "browser" : match[1] === "phone" ? "phone" : "desktop";
  return {
    userId: match[2]!,
    sessionId: `${kind}:${match[2]!}`,
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    clientKind: kind,
  };
};
