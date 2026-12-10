import { createHmac, timingSafeEqual } from "node:crypto";
import {
  DEFAULT_INCOMING_WEBHOOK_TOLERANCE_SECONDS,
  type IncomingWebhookSigning,
} from "@dohc/workspace-contracts/incoming-webhooks";

function sameHex(expected: string, candidate: string): boolean {
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(candidate.toLowerCase(), "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function hmacHex(secret: string, ...parts: (string | Uint8Array)[]): string {
  const hmac = createHmac("sha256", secret);
  for (const part of parts) hmac.update(part);
  return hmac.digest("hex");
}

/**
 * Checks a delivery's signature over its exact bytes. Stripe signs `<t>.<body>` and lists one `v1=`
 * per active secret, so any match passes while `t` is within the tolerance. GitHub signs the body in
 * `X-Hub-Signature-256: sha256=<hex>`; other senders use `X-Webhook-Signature` the same way.
 */
export function verifyIncomingWebhookSignature(input: {
  readonly signing: IncomingWebhookSigning;
  readonly secret: string;
  readonly headers: Pick<Headers, "get">;
  readonly body: Uint8Array;
  readonly nowMs: number;
}): boolean {
  const { signing, secret, headers, body } = input;
  if (signing.scheme === "stripe") {
    const fields = (headers.get("stripe-signature") ?? "").split(",").map((part) => {
      const at = part.indexOf("=");
      return at < 0
        ? (["", ""] as const)
        : ([part.slice(0, at).trim(), part.slice(at + 1).trim()] as const);
    });
    const stamps = fields.filter(([key]) => key === "t");
    const timestamp = stamps.length === 1 ? stamps[0]![1] : "";
    if (!/^\d{1,12}$/u.test(timestamp)) return false;
    const tolerance = signing.toleranceSeconds ?? DEFAULT_INCOMING_WEBHOOK_TOLERANCE_SECONDS;
    if (Math.abs(input.nowMs / 1000 - Number(timestamp)) > tolerance) return false;
    const expected = hmacHex(secret, `${timestamp}.`, body);
    return fields.some(([key, value]) => key === "v1" && sameHex(expected, value));
  }
  const header = signing.scheme === "github" ? "x-hub-signature-256" : "x-webhook-signature";
  const sent = headers.get(header)?.trim() ?? "";
  const hex = sent.toLowerCase().startsWith("sha256=") ? sent.slice(7) : sent;
  if (signing.scheme === "github" && hex === sent) return false;
  return sameHex(hmacHex(secret, body), hex);
}

function jsonField(body: Uint8Array, key: string): string | null {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
    const value = (parsed as Record<string, unknown> | null)?.[key];
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

/** The event a delivery names: GitHub's `X-GitHub-Event`, else the JSON body's `type`, as Stripe sends. */
export function incomingWebhookEventType(
  scheme: IncomingWebhookSigning["scheme"] | null,
  headers: Pick<Headers, "get">,
  body: Uint8Array,
): string | null {
  return scheme === "github" ? headers.get("x-github-event") : jsonField(body, "type");
}

/** The sender's own delivery id, so its retries of one event queue once. */
export function nativeIncomingWebhookDeliveryKey(
  scheme: IncomingWebhookSigning["scheme"],
  headers: Pick<Headers, "get">,
  body: Uint8Array,
): string | null {
  if (scheme === "github") return headers.get("x-github-delivery")?.trim() || null;
  if (scheme === "stripe") {
    const id = jsonField(body, "id");
    return id && /^evt_[A-Za-z0-9_]{1,124}$/u.test(id) ? id : null;
  }
  return null;
}
