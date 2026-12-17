import { jsonResponse, readBoundedJson, TokenBucketLimiter } from "@dohc/service-http";
import {
  MAX_WORKSPACE_SECRETS,
  WorkspaceSecretName,
  WorkspaceSecretWriteInput,
} from "@dohc/workspace-contracts/workspace-secrets";
import { badRequest, notFound, relayError } from "./errors";
import type { SyncRelayStorage } from "./storage";
import { SyncRelayQuotaExceededError } from "./storage/errors";
import {
  sealWorkspaceSecret,
  unsealWorkspaceSecret,
  type WorkspaceSecretKeyring,
} from "./workspaceSecretCrypto";

export const WORKSPACE_SECRET_MAX_BODY_BYTES = 16 * 1024;
export const WORKSPACE_SECRET_BUCKET_CAPACITY = 20;
export const WORKSPACE_SECRET_REFILL_PER_SECOND = 0.5;
export const WORKSPACE_SECRET_MAX_OWNERS = 10_000;

export type WorkspaceSecretRoute =
  | { readonly route: "workspace-secrets"; readonly workspaceId: string }
  | { readonly route: "workspace-secret"; readonly workspaceId: string; readonly name: string };

export function createWorkspaceSecretRateLimiter(): TokenBucketLimiter {
  return new TokenBucketLimiter(
    WORKSPACE_SECRET_BUCKET_CAPACITY,
    WORKSPACE_SECRET_REFILL_PER_SECOND,
    WORKSPACE_SECRET_MAX_OWNERS,
  );
}

function secretErrorResponse(code: string, status: number, error: string): Response {
  return jsonResponse({ ok: false, code, error }, status, { "cache-control": "no-store" });
}

export function createWorkspaceSecretRoutes(options: {
  readonly storage: Pick<
    SyncRelayStorage,
    "listWorkspaceSecrets" | "upsertWorkspaceSecret" | "deleteWorkspaceSecret"
  >;
  readonly keyring: WorkspaceSecretKeyring | null;
  readonly nowMs: () => number;
  readonly rateLimiter: TokenBucketLimiter;
  readonly secretsChanged: (workspaceId: string) => void;
}) {
  return async function respondToWorkspaceSecrets(
    request: Request,
    route: WorkspaceSecretRoute,
    ownerUserId: string,
    recheckAuthority: () => Promise<void>,
  ): Promise<Response> {
    if (!options.rateLimiter.allow(ownerUserId, options.nowMs())) {
      return secretErrorResponse(
        "workspace_secret_rate_limited",
        429,
        "too many workspace secret requests",
      );
    }

    if (route.route === "workspace-secrets") {
      if (request.method !== "GET") throw relayError("method_not_allowed");
      if (!options.keyring) {
        return secretErrorResponse(
          "secrets_unavailable",
          503,
          "workspace secrets are not configured on this server",
        );
      }
      const secrets = options.storage.listWorkspaceSecrets(route.workspaceId);
      return jsonResponse({ ok: true, secrets, limit: MAX_WORKSPACE_SECRETS }, 200, {
        "cache-control": "no-store",
      });
    }

    const parsedName = WorkspaceSecretName.safeParse(route.name);
    if (!parsedName.success) {
      throw badRequest(parsedName.error.issues[0]?.message ?? "Invalid secret name.");
    }
    const name = parsedName.data;

    if (request.method === "PUT") {
      if (!options.keyring) {
        return secretErrorResponse(
          "secrets_unavailable",
          503,
          "workspace secrets are not configured on this server",
        );
      }
      const body = await readBoundedJson(
        request,
        WORKSPACE_SECRET_MAX_BODY_BYTES,
        request.signal,
      ).catch((error: unknown) => {
        if (error instanceof RangeError) throw relayError("payload_too_large");
        throw badRequest("Request body must be valid JSON.");
      });
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw badRequest("Request body must be a JSON object.");
      }
      const parsed = WorkspaceSecretWriteInput.safeParse({ ...body, name });
      if (!parsed.success) {
        throw badRequest(parsed.error.issues[0]?.message ?? "Invalid secret payload.");
      }
      await recheckAuthority();
      const input = parsed.data;
      const allowedHosts = input.usage === "http-header" ? input.allowedHosts : [];
      const keyring = options.keyring;
      try {
        const result = options.storage.upsertWorkspaceSecret({
          workspaceId: route.workspaceId,
          ownerUserId,
          name: input.name,
          mode: input.mode,
          usage: input.usage,
          allowedHosts,
          keyId: keyring.activeId,
          nowMs: options.nowMs(),
          ...(input.mode === "update-hosts"
            ? {
                expectedGeneration: input.expectedGeneration,
                expectedCreatedAtMs: input.expectedCreatedAtMs,
                reseal: (existing, nextGeneration) => {
                  const plaintext = unsealWorkspaceSecret({
                    sealed: existing.sealedValue,
                    keyring,
                    workspaceId: route.workspaceId,
                    ownerUserId,
                    name: input.name,
                    usage: existing.usage,
                    allowedHosts: existing.allowedHosts,
                    generation: existing.generation,
                    keyId: existing.keyId,
                  });
                  if (plaintext === null) return null;
                  return sealWorkspaceSecret({
                    plaintext,
                    keyring,
                    workspaceId: route.workspaceId,
                    ownerUserId,
                    name: input.name,
                    usage: "http-header",
                    allowedHosts,
                    generation: nextGeneration,
                    keyId: keyring.activeId,
                  });
                },
              }
            : {
                seal: (generation) =>
                  sealWorkspaceSecret({
                    plaintext: input.value,
                    keyring,
                    workspaceId: route.workspaceId,
                    ownerUserId,
                    name: input.name,
                    usage: input.usage,
                    allowedHosts,
                    generation,
                    keyId: keyring.activeId,
                  }),
              }),
        });
        if (!result.ok) {
          switch (result.reason) {
            case "unauthorized":
              throw notFound();
            case "already-exists":
              return secretErrorResponse(
                "workspace_secret_already_exists",
                409,
                `A secret named ${input.name} already exists. Use Replace to update it.`,
              );
            case "not-found":
              return secretErrorResponse(
                "workspace_secret_not_found",
                404,
                `Secret ${input.name} no longer exists.`,
              );
            case "wrong-usage":
              return secretErrorResponse(
                "workspace_secret_wrong_usage",
                400,
                `Allowed websites can only be updated on API key secrets, not ${input.name}.`,
              );
            case "stale":
              return secretErrorResponse(
                "workspace_secret_stale",
                409,
                `Secret ${input.name} changed since you opened it. Close and reopen it to try again.`,
              );
            case "unseal-failed":
              return secretErrorResponse(
                "workspace_secret_unseal_failed",
                500,
                `Could not open existing secret ${input.name} to update allowed websites. Use Replace to enter a new value.`,
              );
            case "limit-reached":
              return secretErrorResponse(
                "workspace_secret_limit_reached",
                409,
                `Workspace secret limit reached (${result.count} of ${result.limit} secrets). Delete an unused secret first.`,
              );
          }
        }
        options.secretsChanged(route.workspaceId);
        return jsonResponse(
          {
            ok: true,
            secret: result.secret,
            secrets: result.secrets,
            limit: MAX_WORKSPACE_SECRETS,
          },
          200,
          { "cache-control": "no-store" },
        );
      } catch (error) {
        if (error instanceof SyncRelayQuotaExceededError) {
          throw Object.assign(relayError("quota_exceeded"), { limit: error.limit });
        }
        throw error;
      }
    }

    if (request.method === "DELETE") {
      if (!options.keyring) {
        return secretErrorResponse(
          "secrets_unavailable",
          503,
          "workspace secrets are not configured on this server",
        );
      }
      const result = options.storage.deleteWorkspaceSecret(route.workspaceId, ownerUserId, name);
      if (!result.ok) throw notFound();
      options.secretsChanged(route.workspaceId);
      return jsonResponse(
        {
          ok: true,
          deleted: result.deleted,
          secrets: result.secrets,
          limit: MAX_WORKSPACE_SECRETS,
        },
        200,
        { "cache-control": "no-store" },
      );
    }

    throw relayError("method_not_allowed");
  };
}
