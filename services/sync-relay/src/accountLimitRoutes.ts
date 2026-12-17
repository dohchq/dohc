import { createHash, timingSafeEqual } from "node:crypto";
import { jsonResponse } from "@dohc/service-http";
import type { ResolveAccountSession } from "@dohc/workspace-auth/session";
import { bearerAccountSession } from "./accountWorkspaceRoutes";
import { relayError } from "./errors";
import { guardRelayResponses } from "./relayResponseStanding";
import type { SyncRelayStorage } from "./storage";
import { accountIsFenced } from "./storage/accountDeletion";
import {
  readAccountPlan,
  readAccountUsage,
  writeAccountPlan,
  type StoredAccountPlan,
} from "./storage/accountPlans";
import type { StorageContext } from "./storage/context";

export const ACCOUNT_PLAN_PATH = "/internal/account-plans/";
export const ACCOUNT_PLAN_KEY_HEADER = "x-dohc-account-plan-key";
const MAX_BODY_BYTES = 1024;
const MAX_MS = Number.MAX_SAFE_INTEGER;

const digest = (value: string) => createHash("sha256").update(value).digest();
const answer = (status: number, body: Record<string, unknown>) =>
  jsonResponse(body, status, { "cache-control": "no-store" });
const notFound = () => answer(404, { ok: false, error: "not found" });
const bad = (error: string) => answer(400, { ok: false, code: "bad_request", error });

function limit(value: unknown, min: number): number | null | undefined {
  if (value === null) return null;
  return Number.isSafeInteger(value) && (value as number) >= min ? (value as number) : undefined;
}

async function readBody(request: Request): Promise<unknown> {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) throw tooLarge;
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > MAX_BODY_BYTES) throw tooLarge;
  if (bytes.byteLength === 0) return {};
  return JSON.parse(new TextDecoder().decode(bytes));
}
const tooLarge = new Error("too large");

/** Reads a required DELETE revision from `?updatedAtMs=` or a JSON object body `{ updatedAtMs }`. */
function parseDeleteUpdatedAtMs(url: URL, body: unknown): number | string {
  const query = url.searchParams.get("updatedAtMs");
  if (query !== null) {
    if (!/^(?:0|[1-9]\d*)$/.test(query)) return "updatedAtMs must be a non-negative integer.";
    const parsed = Number(query);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_MS)
      return "updatedAtMs must be a non-negative integer.";
    return parsed;
  }
  if (body === null || typeof body !== "object" || Array.isArray(body))
    return "Send a JSON object.";
  const fields = body as Record<string, unknown>;
  if (Object.keys(fields).some((key) => key !== "updatedAtMs"))
    return "DELETE accepts only updatedAtMs.";
  const value = fields.updatedAtMs;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_MS)
    return "updatedAtMs must be a non-negative integer.";
  return value;
}
/** Reads a PUT body, or says what is wrong with it. */
function parsePlan(body: unknown): StoredAccountPlan | string {
  if (body === null || typeof body !== "object" || Array.isArray(body))
    return "Send a JSON object.";
  const fields = body as Record<string, unknown>;
  const known = [
    "planName",
    "storageQuotaBytes",
    "maxWorkspaces",
    "maxPublications",
    "updatedAtMs",
  ];
  if (Object.keys(fields).some((key) => !known.includes(key)))
    return `A plan has only ${known.join(", ")}.`;
  const { planName, updatedAtMs } = fields;
  if (typeof planName !== "string" || planName.length < 1 || planName.length > 64)
    return "planName must be 1 to 64 characters.";
  const plan = {
    planName,
    storageQuotaBytes: limit(fields.storageQuotaBytes, 1),
    maxWorkspaces: limit(fields.maxWorkspaces, 1),
    maxPublications: limit(fields.maxPublications, 0),
    updatedAtMs,
  };
  if (plan.storageQuotaBytes === undefined) return "storageQuotaBytes must be null or at least 1.";
  if (plan.maxWorkspaces === undefined) return "maxWorkspaces must be null or at least 1.";
  if (plan.maxPublications === undefined) return "maxPublications must be null or at least 0.";
  if (!Number.isSafeInteger(updatedAtMs) || (updatedAtMs as number) < 0)
    return "updatedAtMs must be a non-negative integer.";
  return plan as StoredAccountPlan;
}

/**
 * Lets the server's billing set an account's plan: GET reads it, PUT sets it,
 * DELETE returns the account to the server's defaults. Each change carries the
 * time billing made it, and an older change than the stored one is refused,
 * so changes that arrive out of order can't bring back a cancelled plan.
 * Without the key the routes don't exist.
 */
export function createAccountPlanRoute(options: { storage: SyncRelayStorage; key: string }) {
  const storage = options.storage as StorageContext;
  const key = digest(options.key);
  return guardRelayResponses(storage, async (request: Request): Promise<Response> => {
    const presented = request.headers.get(ACCOUNT_PLAN_KEY_HEADER);
    if (presented === null || !timingSafeEqual(digest(presented), key)) return notFound();
    const url = new URL(request.url);
    let userId: string;
    try {
      userId = decodeURIComponent(url.pathname.slice(ACCOUNT_PLAN_PATH.length));
    } catch {
      return notFound();
    }
    if (userId.length < 1 || userId.length > 256 || userId.includes("/")) return notFound();
    let body: unknown;
    try {
      body = request.method === "GET" ? {} : await readBody(request);
    } catch (error) {
      return error === tooLarge
        ? answer(413, { ok: false, code: "payload_too_large", error: "Send at most 1 KiB." })
        : bad("Send a JSON object.");
    }
    let plan: StoredAccountPlan | undefined;
    if (request.method === "PUT") {
      const parsed = parsePlan(body);
      if (typeof parsed === "string") return bad(parsed);
      plan = parsed;
    } else if (request.method === "DELETE") {
      const updatedAtMs = parseDeleteUpdatedAtMs(url, body);
      if (typeof updatedAtMs === "string") return bad(updatedAtMs);
      plan = {
        planName: null,
        storageQuotaBytes: null,
        maxWorkspaces: null,
        maxPublications: null,
        updatedAtMs,
      };
    } else if (request.method !== "GET") {
      return answer(405, { ok: false, code: "method_not_allowed", error: "method not allowed" });
    }
    return storage.tx(() => {
      if (accountIsFenced(storage, userId))
        return answer(404, {
          ok: false,
          code: "account_deleted",
          error: "This account was deleted. Cancel its subscription.",
        });
      if (request.method === "GET")
        return answer(200, { ok: true, plan: readAccountPlan(storage, userId) });
      const written = writeAccountPlan(storage, userId, plan!);
      return written.ok
        ? answer(200, { ok: true, plan: written.plan })
        : answer(409, {
            ok: false,
            code: "conflict",
            error: "A later plan change is already stored.",
            storedUpdatedAtMs: written.storedUpdatedAtMs,
          });
    });
  });
}

/** The signed-in account's usage beside its limits, for its own Settings. Bearer only. */
export function createAccountUsageRoute(options: {
  storage: SyncRelayStorage;
  resolveAccountSession: ResolveAccountSession;
  billingUrl: string | null;
}) {
  const storage = options.storage as StorageContext;
  return async (request: Request): Promise<Response> => {
    if (request.method !== "GET") throw relayError("method_not_allowed");
    const { userId } = await bearerAccountSession(storage, options.resolveAccountSession, request);
    const usage = storage.readTx(() => readAccountUsage(storage, userId));
    return answer(200, { ok: true, ...usage, billingUrl: options.billingUrl });
  };
}
