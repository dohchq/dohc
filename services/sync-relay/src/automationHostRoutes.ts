import { jsonResponse, readBoundedJson, type TokenBucketLimiter } from "@dohc/service-http";
import {
  AUTOMATION_COMPUTER_LABEL_MAX_CHARS,
  AUTOMATION_HOST_MAX_BODY_BYTES,
  AUTOMATION_HOST_REACH_MAX_BYTES,
  AUTOMATION_HOST_RELEASE_MAX_BODY_BYTES,
  AUTOMATION_INSTALL_ID_MAX_CHARS,
  AUTOMATION_SERVER_INSTALL_ID,
  isNoticeLine,
  type RelayAutomationGroupHandoverResponse,
} from "@dohc/workspace-contracts/relay";
import { badRequest, notFound, relayError } from "./errors";
import type { SyncRelayStorage } from "./storage";
import type { WorkspaceOwnerCheck } from "./storage/workspaces";
import type { AutomationServer } from "./storage/automationHosts";

// Changes to the host, per owner: a burst of 60, then one a second. An
// owner's computers check in when they open, on reconnect, and about once a
// minute before a run.
export const AUTOMATION_HOST_BUCKET_CAPACITY = 60;
export const AUTOMATION_HOST_REFILL_PER_SECOND = 1;
export const AUTOMATION_HOST_MAX_OWNERS = 10_000;

const AUTOMATION_HOST_ACTIONS = ["check-in", "choose", "release", "take-over", "groups"] as const;

export type AutomationHostRoute = {
  route: "automation-host";
  workspaceId: string;
  action: "read" | (typeof AUTOMATION_HOST_ACTIONS)[number];
};

export function parseAutomationHostAction(
  value: string | undefined,
): AutomationHostRoute["action"] | null {
  if (value === undefined) return "read";
  return AUTOMATION_HOST_ACTIONS.find((action) => action === value) ?? null;
}

// Which of the owner's computers, or the server, runs the workspace's
// schedules and Group-message automations. Every route acts for the
// workspace owner only: it checks ownership before it reads the body, and
// storage checks it again in each transaction because reading the body can
// yield. `server` is this server while it runs automations, else null. Only
// the server itself acts for the server: a computer's check-in or release
// naming it is refused.
export function createAutomationHostRoutes(
  storage: Pick<
    SyncRelayStorage,
    | "readAutomationHost"
    | "checkInAutomationComputer"
    | "chooseAutomationHost"
    | "releaseAutomationHost"
    | "takeOverAutomationHost"
    | "readAutomationGroupHandover"
  > &
    WorkspaceOwnerCheck,
  nowMs: () => number,
  changeRateLimiter: TokenBucketLimiter,
  server: AutomationServer | null,
) {
  return async function respondToAutomationHost(
    request: Request,
    route: AutomationHostRoute,
    ownerUserId: string,
  ): Promise<Response> {
    const scope = { workspaceId: route.workspaceId, ownerUserId, server, nowMs: nowMs() };
    if (!storage.workspaces.isOwnedBy(route.workspaceId, ownerUserId)) throw notFound();
    if (route.action === "read") {
      if (request.method !== "GET") throw relayError("method_not_allowed");
      return jsonResponse({ ok: true, ...storage.readAutomationHost(scope) }, 200);
    }
    if (route.action === "groups") {
      if (request.method !== "GET") throw relayError("method_not_allowed");
      const asked = new URL(request.url).searchParams.get("generation");
      const kept = storage.readAutomationGroupHandover({
        ...scope,
        generation: generation(asked === null || asked === "" ? Number.NaN : Number(asked)),
      });
      const answer: RelayAutomationGroupHandoverResponse = { ok: true, ...kept };
      return jsonResponse(answer, 200);
    }
    if (request.method !== "POST") throw relayError("method_not_allowed");
    if (!changeRateLimiter.allow(ownerUserId, nowMs()))
      throw relayError("automation_host_rate_limited");
    const body = await readBody(
      request,
      route.action === "release"
        ? AUTOMATION_HOST_RELEASE_MAX_BODY_BYTES
        : AUTOMATION_HOST_MAX_BODY_BYTES,
    );
    const state = (() => {
      switch (route.action) {
        case "check-in":
          if (typeof body.claim !== "boolean") throw badRequest("claim must be true or false");
          return storage.checkInAutomationComputer({
            ...scope,
            installId: computerInstallId(body.installId),
            label: label(body.label),
            claim: body.claim,
          });
        case "choose":
          return storage.chooseAutomationHost({
            ...scope,
            installId: installId(body.installId),
            generation: generation(body.generation),
          });
        case "release":
          return storage.releaseAutomationHost({
            ...scope,
            installId: computerInstallId(body.installId),
            generation: generation(body.generation),
            releasedThroughMs: nonNegativeInteger(body.releasedThroughMs, "releasedThroughMs"),
            groups: groupHandover(body.groups),
            reach: reachHandover(body.reach),
            groupsWatched: nonNegativeInteger(body.groupsWatched, "groupsWatched"),
          });
        case "take-over":
          return storage.takeOverAutomationHost({
            ...scope,
            generation: generation(body.generation),
          });
      }
    })();
    return jsonResponse({ ok: true, ...state }, 200);
  };
}

async function readBody(request: Request, maxBytes: number): Promise<Record<string, unknown>> {
  let value: unknown;
  try {
    value = await readBoundedJson(request, maxBytes, request.signal);
  } catch (error) {
    if (error instanceof RangeError) throw relayError("payload_too_large");
    throw badRequest("request body must be valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw badRequest("request body must be a JSON object");
  }
  return value as Record<string, unknown>;
}

// The Group handover a release carries, kept as the JSON text it arrived as.
// Only the next host's engine reads it.
function groupHandover(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw badRequest("groups must be a JSON object");
  }
  return JSON.stringify(value);
}

// The reach verdicts a release carries, kept as JSON text the relay does not
// read, or null when the computer releasing could not read its own.
function reachHandover(value: unknown): string | null {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw badRequest("reach must be a JSON object or null");
  }
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > AUTOMATION_HOST_REACH_MAX_BYTES)
    throw relayError("payload_too_large");
  return text;
}

function installId(value: unknown): string {
  if (!isNoticeLine(value, AUTOMATION_INSTALL_ID_MAX_CHARS))
    throw badRequest("installId is invalid");
  return value;
}

// An install id a computer sends about itself, never the server's.
export function computerInstallId(value: unknown): string {
  const id = installId(value);
  if (id === AUTOMATION_SERVER_INSTALL_ID) throw badRequest("installId is reserved for the server");
  return id;
}

function label(value: unknown): string {
  if (!isNoticeLine(value, AUTOMATION_COMPUTER_LABEL_MAX_CHARS))
    throw badRequest("label is invalid");
  return value;
}

function generation(value: unknown): number {
  return nonNegativeInteger(value, "generation");
}

function nonNegativeInteger(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw badRequest(`${name} must be a non-negative integer`);
  }
  return value;
}
