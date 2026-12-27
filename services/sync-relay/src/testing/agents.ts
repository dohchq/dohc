import { expect } from "vitest";
import { errorResponse, notFound } from "../errors";
import { pkceS256Challenge } from "../linkSecurity";
import type { SyncRelayHandler } from "../server";
import { json, RELAY_EXCHANGE_KEY, request } from "./index";

export const REDIRECT = "http://127.0.0.1:43110/callback";
export const VERIFIER = "agent-pkce-verifier-0123456789-abcdefghijklmnopqrstuvwxyz";

export async function ok(response: Response): Promise<Record<string, unknown>> {
  expect(response.status, await response.clone().text()).toBe(200);
  return json(response);
}

export async function expectRefused(response: Response): Promise<void> {
  const refusal = errorResponse(notFound());
  expect({ status: response.status, body: await response.text() }).toEqual({
    status: refusal.status,
    body: await refusal.text(),
  });
}

type HandlerFixture = { h: SyncRelayHandler };

export function internal(
  f: HandlerFixture,
  path: string,
  body: unknown,
  exchangeKey: string | null = RELAY_EXCHANGE_KEY,
): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (exchangeKey !== null) headers["x-dohc-relay-exchange-key"] = exchangeKey;
  return f.h(
    request(null, `/sync/link/${path}`, { method: "POST", headers, body: JSON.stringify(body) }),
  );
}

export async function connectLinkAgent(
  f: HandlerFixture,
  resource: string,
  clientName: string,
  state?: string,
) {
  const send = async (path: string, body: unknown) => ok(await internal(f, path, body));
  const client = await send("agent-clients", {
    registration: "registered",
    redirectUris: [REDIRECT],
    clientName,
  });
  const clientId = String(client.clientId);
  const authorization = await send("agent-authorizations", {
    clientId,
    resource,
    redirectUri: REDIRECT,
    codeChallenge: pkceS256Challenge(VERIFIER),
    codeChallengeMethod: "S256",
    state,
  });
  const decision = await send("agent-authorizations/decision", {
    requestId: String(authorization.requestId),
    decision: "allow",
  });
  const tokens = await send("agent-token", {
    grantType: "authorization_code",
    clientId,
    code: String(decision.code),
    redirectUri: REDIRECT,
    codeVerifier: VERIFIER,
    resource,
  });
  const accessToken = String(tokens.accessToken);
  const { connectionId } = await send("agent-introspect", { accessToken });
  return {
    clientId,
    accessToken,
    refreshToken: String(tokens.refreshToken),
    connectionId: String(connectionId),
  };
}
