import { createHash } from "node:crypto";
import { z } from "zod";
import {
  HTTP_HEADER_NAME_PATTERN,
  HTTP_HEADER_VALUE_PATTERN,
  MAX_AUTOMATION_ID_LENGTH,
  MAX_HTTP_BODY_BYTES,
  MAX_HTTP_HEADERS,
  MAX_HTTP_HEADER_VALUE_BYTES,
  MAX_HTTP_RESPONSE_BYTES,
  isForbiddenHttpHeader,
  type AutomationHttpStep,
} from "./automations";
import type { WorkspaceSecretSummary } from "./workspaceSecrets";

export const AUTOMATION_CHAIN_DEPTH_CAP = 4;
export const MAX_WORKSPACE_HTTP_APPROVALS = 500;

export const HttpStepApprovalDigest = z
  .string()
  .regex(/^[0-9a-f]{64}$/u, "Approval digest must be a 64-character lowercase SHA-256 hex string.");

export const HttpStepApprovalWriteInput = z
  .object({
    approvalDigest: HttpStepApprovalDigest,
    collectionId: z.string().min(1).max(256),
    collectionPath: z.string().min(1).max(1_024),
    automationId: z.string().min(1).max(MAX_AUTOMATION_ID_LENGTH),
    stepOrdinal: z.number().int().min(0).max(24),
  })
  .strict();
export type HttpStepApprovalWriteInput = z.output<typeof HttpStepApprovalWriteInput>;

const EvaluatedHttpHeaderSchema = z
  .object({
    name: z
      .string()
      .regex(HTTP_HEADER_NAME_PATTERN)
      .refine((name) => !isForbiddenHttpHeader(name), "Header name is forbidden."),
    value: z
      .string()
      .refine(
        (value) =>
          HTTP_HEADER_VALUE_PATTERN.test(value) &&
          Buffer.byteLength(value, "utf8") <= MAX_HTTP_HEADER_VALUE_BYTES,
        "Header value is invalid.",
      ),
  })
  .strict();

export const OutboundWebhookDispatchRequest = z
  .object({
    collectionId: z.string().min(1).max(256),
    collectionPath: z.string().min(1).max(1_024),
    automationId: z.string().min(1).max(MAX_AUTOMATION_ID_LENGTH),
    stepOrdinal: z.number().int().min(0).max(24),
    approvalDigest: HttpStepApprovalDigest,
    deliveryId: z.string().regex(/^[0-9a-f]{64}$/u),
    chainDepth: z.number().int().min(0).max(AUTOMATION_CHAIN_DEPTH_CAP),
    evaluatedSafeHeaders: z.array(EvaluatedHttpHeaderSchema).max(MAX_HTTP_HEADERS),
    evaluatedBody: z
      .string()
      .refine(
        (body) => Buffer.byteLength(body, "utf8") <= MAX_HTTP_BODY_BYTES,
        "Request body exceeds limit.",
      )
      .nullable(),
    defaultContentType: z
      .enum(["application/json", "text/plain; charset=utf-8"])
      .nullable()
      .optional(),
  })
  .strict();
export type OutboundWebhookDispatchRequest = z.output<typeof OutboundWebhookDispatchRequest>;

export const OutboundWebhookDispatchResponse = z.discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      status: z.number().int().min(200).max(299),
      deduplicated: z.boolean().optional(),
      response: z.json().optional(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      error: z.string().min(1).max(128),
      status: z.number().int().min(100).max(599).optional(),
      reason: z.string().min(1).max(500),
      deduplicated: z.boolean().optional(),
      beforeSend: z.boolean().optional(),
    })
    .strict(),
]);
export type OutboundWebhookDispatchResponse = z.output<typeof OutboundWebhookDispatchResponse>;

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function httpStepSecretNames(
  step: Pick<AutomationHttpStep, "url" | "secretHeaders">,
): string[] {
  const names = new Set(step.secretHeaders.map((header) => header.secret));
  if (step.url.kind === "secret") names.add(step.url.secret);
  return [...names].sort(compareCodeUnits);
}

type SecretIdentity = {
  readonly usage: "http-header" | "http-url";
  readonly allowedHosts: readonly string[];
  readonly createdAtMs: number;
  readonly generation: number;
};

/**
 * What an approval remembers about a secret: its usage and creation time, so
 * rotating a value or widening a header secret's allowed websites keeps the
 * approval while deleting and recreating the secret requires a new approval.
 */
export function workspaceSecretApprovalBinding(secret: SecretIdentity): string {
  return JSON.stringify([secret.usage, secret.createdAtMs]);
}

/** Legacy v1/v2 secret binding kept only for dual-accepting pre-upgrade approvals. */
export function legacyWorkspaceSecretApprovalBinding(secret: SecretIdentity): string {
  return JSON.stringify(
    secret.usage === "http-header"
      ? [secret.usage, [...secret.allowedHosts].sort(compareCodeUnits), secret.createdAtMs]
      : [secret.usage, secret.createdAtMs, secret.generation],
  );
}

/** Accepts both current `[usage, createdAtMs]` and legacy 3-element bindings. */
export function secretApprovalBindingMatches(
  approvedBinding: string | undefined,
  secret: SecretIdentity,
): boolean {
  if (approvedBinding === undefined) return false;
  if (approvedBinding === workspaceSecretApprovalBinding(secret)) return true;
  try {
    const parsed: unknown = JSON.parse(approvedBinding);
    if (!Array.isArray(parsed) || parsed.length !== 3 || parsed[0] !== secret.usage) return false;
    return secret.usage === "http-header"
      ? parsed[2] === secret.createdAtMs
      : parsed[1] === secret.createdAtMs;
  } catch {
    return false;
  }
}

export function httpStepSecretProblem(
  step: Pick<AutomationHttpStep, "url" | "secretHeaders">,
  secrets: readonly WorkspaceSecretSummary[],
): string | null {
  const uses = [
    ...(step.url.kind === "secret" ? [{ name: step.url.secret, usage: "http-url" as const }] : []),
    ...step.secretHeaders.map((header) => ({ name: header.secret, usage: "http-header" as const })),
  ];
  for (const use of uses) {
    const secret = secrets.find((candidate) => candidate.name === use.name);
    if (!secret) return `Add the secret ${use.name} in Settings, then allow this step.`;
    if (secret.usage !== use.usage) {
      return `${use.name} is saved as ${secret.usage === "http-url" ? "a webhook link" : "an API key"}, but this step uses it as ${use.usage === "http-url" ? "a webhook link" : "an API key"}. Fix it in Settings, then allow this step.`;
    }
  }
  return null;
}

const mapSecretBindings = (
  secrets: readonly WorkspaceSecretSummary[] | null,
  encode: (secret: SecretIdentity) => string,
): Map<string, string> | null =>
  secrets === null ? null : new Map(secrets.map((secret) => [secret.name, encode(secret)]));

export const workspaceSecretApprovalBindings = (
  secrets: readonly WorkspaceSecretSummary[] | null,
) => mapSecretBindings(secrets, workspaceSecretApprovalBinding);

export const legacyWorkspaceSecretApprovalBindings = (
  secrets: readonly WorkspaceSecretSummary[] | null,
) => mapSecretBindings(secrets, legacyWorkspaceSecretApprovalBinding);

function hashApprovalFields(
  tagNoSecrets: string,
  tagWithSecrets: string,
  fields: readonly unknown[],
  step: Pick<AutomationHttpStep, "url" | "secretHeaders">,
  secretBindings: ReadonlyMap<string, string> | null,
): string | null {
  const secretNames = httpStepSecretNames(step);
  if (secretNames.length === 0) {
    return createHash("sha256")
      .update(JSON.stringify([tagNoSecrets, ...fields]))
      .digest("hex");
  }
  if (secretBindings === null) return null;
  return createHash("sha256")
    .update(
      JSON.stringify([
        tagWithSecrets,
        ...fields,
        secretNames.map((name) => [name, secretBindings.get(name) ?? null]),
      ]),
    )
    .digest("hex");
}

function stepUrlAndSecrets(step: Pick<AutomationHttpStep, "url" | "secretHeaders">) {
  return {
    urlBinding:
      step.url.kind === "literal" ? ["literal", step.url.url] : ["secret", step.url.secret],
    secretHeaderRefs: step.secretHeaders
      .map((header) => [header.name.toLowerCase(), header.secret, header.prefix ?? ""] as const)
      .sort((left, right) => compareCodeUnits(left[0], right[0])),
  };
}

/**
 * Deterministic SHA-256 digest binding an owner's Desktop UI approval of one
 * outbound HTTP step to its Collection id and path, automation id, destination,
 * HTTP method, response-reading mode (`as !== null`), secret header references,
 * and each named secret's approval binding.
 */
export function computeHttpStepApprovalDigest(input: {
  readonly collectionId: string;
  readonly collectionPath: string;
  readonly automationId: string;
  readonly step: Pick<AutomationHttpStep, "url" | "method" | "secretHeaders" | "as">;
  readonly secretBindings: ReadonlyMap<string, string> | null;
}): string | null {
  const { urlBinding, secretHeaderRefs } = stepUrlAndSecrets(input.step);
  return hashApprovalFields(
    "dohc-http-step-approval-v3",
    "dohc-http-step-approval-v3",
    [
      input.collectionId,
      input.collectionPath,
      input.automationId,
      urlBinding,
      input.step.method,
      input.step.as !== null,
      secretHeaderRefs,
    ],
    input.step,
    input.secretBindings,
  );
}

/** Legacy v1/v2 approval digest retained for read-side dual acceptance during upgrades. */
export function computeLegacyHttpStepApprovalDigest(input: {
  readonly collectionId: string;
  readonly collectionPath: string;
  readonly automationId: string;
  readonly stepOrdinal: number;
  readonly step: Pick<AutomationHttpStep, "url" | "method" | "headers" | "secretHeaders">;
  readonly definitionDigest: string;
  readonly codeFileHashes: ReadonlyArray<{ readonly file: string; readonly sha256: string }>;
  readonly secretBindings: ReadonlyMap<string, string> | null;
}): string | null {
  const { urlBinding, secretHeaderRefs } = stepUrlAndSecrets(input.step);
  const headerNames = input.step.headers
    .map((header) => header.name.toLowerCase())
    .sort(compareCodeUnits);
  const codeFiles = [...input.codeFileHashes]
    .map((entry) => [entry.file, entry.sha256] as const)
    .sort((left, right) => compareCodeUnits(left[0], right[0]));
  return hashApprovalFields(
    "dohc-http-step-approval-v1",
    "dohc-http-step-approval-v2",
    [
      input.collectionId,
      input.collectionPath,
      input.automationId,
      input.stepOrdinal,
      urlBinding,
      input.step.method,
      headerNames,
      secretHeaderRefs,
      input.definitionDigest,
      codeFiles,
    ],
    input.step,
    input.secretBindings,
  );
}

/**
 * Defensively scrubs any unsealed secret value from a status/failure message
 * before persisting or returning it.
 */
export function sanitizeHttpFailureReason(reason: string, secrets: readonly string[]): string {
  return redactSecrets(reason, secrets).slice(0, 500);
}

/** Desktop and relay show the same fixed messages without exposing transport error text. */
export function outboundWebhookFailure(
  code: string | undefined,
  secrets: readonly string[],
  maxResponseBytes: number,
  resultDepth: number,
): { code: string; reason: string } {
  switch (code) {
    case "unsafe_url":
      return {
        code,
        reason: sanitizeHttpFailureReason("Webhook destination URL is not allowed.", secrets),
      };
    case "unsafe_address":
      return {
        code,
        reason: "Webhook destination resolved to a blocked or non-public network address.",
      };
    case "dns_failed":
      return { code, reason: "Webhook destination hostname could not be resolved." };
    case "redirect_refused":
      return { code, reason: "Webhook destination returned a redirect, which is not allowed." };
    case "response_too_large":
      return {
        code,
        reason: `Webhook destination response exceeded the ${maxResponseBytes / 1024} KiB limit.`,
      };
    case "response_interrupted":
      return { code, reason: "Webhook connection closed before a complete response arrived." };
    case "unsupported_response":
      return { code, reason: "Webhook destination did not answer with uncompressed UTF-8 JSON." };
    case "invalid_json":
      return {
        code,
        reason: `Webhook destination answered with JSON that is invalid or nested more than ${resultDepth} levels deep.`,
      };
    default:
      return { code: "transport_failed", reason: "Webhook request failed or timed out." };
  }
}

function secretForms(secrets: readonly string[]): string[] {
  return [...new Set(secrets.flatMap((secret) => [secret, secret.trim()]))].filter(
    (secret) => secret.length > 0,
  );
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  const spans: Array<[number, number]> = [];
  for (const secret of secretForms(secrets)) {
    for (let at = text.indexOf(secret); at >= 0; at = text.indexOf(secret, at + 1)) {
      spans.push([at, at + secret.length]);
    }
  }
  if (spans.length === 0) return text;
  const merged: Array<[number, number]> = [];
  for (const [start, end] of spans.sort((left, right) => left[0] - right[0])) {
    const last = merged.at(-1);
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  let scrubbed = "";
  let from = 0;
  for (const [start, end] of merged) {
    scrubbed += `${text.slice(from, start)}[redacted]`;
    from = end;
  }
  return scrubbed + text.slice(from);
}

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/**
 * What to scrub for a secret destination URL: the URL, and its path parts
 * and query values of 8 or more characters, as sent and decoded.
 */
export function secretUrlScrubValues(rawUrl: string): string[] {
  const url = URL.parse(rawUrl);
  if (url === null) return [rawUrl];
  const parts = url.pathname.split("/").filter((part) => part.length >= 8);
  const raw = url.search
    .slice(1)
    .split("&")
    .map((pair) => pair.slice(pair.indexOf("=") + 1));
  const values = [...url.searchParams.values(), ...raw].filter((value) => value.length >= 8);
  return [...new Set([rawUrl, url.href, ...parts, ...parts.map(decoded), ...values])];
}

function isWord(secret: string): boolean {
  return secret.length < 24 && /^[a-z]+(?:[-_][a-z]+)*$/u.test(secret);
}

export type HttpJsonValue =
  | string
  | number
  | boolean
  | null
  | HttpJsonValue[]
  | { [key: string]: HttpJsonValue };

function scrubJson(value: HttpJsonValue, secrets: readonly string[]): HttpJsonValue | null {
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (typeof value === "number" && secrets.includes(String(value))) return "[redacted]";
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const items: HttpJsonValue[] = [];
    for (const item of value) {
      const scrubbed = scrubJson(item, secrets);
      if (scrubbed === null && item !== null) return null;
      items.push(scrubbed);
    }
    return items;
  }
  const entries: Array<[string, HttpJsonValue]> = [];
  for (const [key, item] of Object.entries(value)) {
    if (secrets.some((secret) => !isWord(secret) && key.includes(secret))) return null;
    const scrubbed = scrubJson(item, secrets);
    if (scrubbed === null && item !== null) return null;
    entries.push([key, scrubbed]);
  }
  return Object.fromEntries(entries);
}

/**
 * Replaces every secret value in a fetched JSON answer. Refuses an answer
 * with a secret in a field name, unless that secret is a plain word such as
 * a REST path part, or one over MAX_HTTP_RESPONSE_BYTES once written back out
 * as JSON.
 */
export function scrubSecretsFromJson(
  value: HttpJsonValue,
  secrets: readonly string[],
): { ok: true; value: HttpJsonValue } | { ok: false; reason: string } {
  const scrubbed = scrubJson(value, secretForms(secrets));
  if (scrubbed === null && value !== null) {
    return {
      ok: false,
      reason: "The answer has a secret in a field name, so dohc did not keep it.",
    };
  }
  const bytes = Buffer.byteLength(JSON.stringify(scrubbed), "utf8");
  if (bytes > MAX_HTTP_RESPONSE_BYTES) {
    return {
      ok: false,
      reason: `The answer is ${Math.ceil(bytes / 1024)} KiB as JSON, over the ${MAX_HTTP_RESPONSE_BYTES / 1024} KiB limit.`,
    };
  }
  return { ok: true, value: scrubbed };
}
