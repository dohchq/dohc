import {
  MAX_WORKSPACE_SECRETS,
  WorkspaceSecretSummary,
  type CopyLocalWorkspaceSecretsInput,
  type CopyLocalWorkspaceSecretsResult,
  type WorkspaceSecretsState,
} from "@dohc/workspace-contracts/workspace-secrets";
import {
  WorkspaceSecretStorageUnavailableError,
  type LocalWorkspaceSecretStore,
} from "./localWorkspaceSecretStore";
import { SERVER_SESSION_ENDED, type RelayShareResponses } from "./relayShareResponses";

const DEFAULT_RATE_LIMIT_DELAY_MS = 2_100;
const MIN_RATE_LIMIT_DELAY_MS = 1_000;
const MAX_RATE_LIMIT_DELAY_MS = 5_000;
const DEFAULT_RATE_LIMIT_MAX_RETRIES = 2;

const RATE_LIMITED_MESSAGE =
  "Your server rate-limited secret updates. Wait a moment and try copying the remaining secrets again.";

function parseRetryAfterMs(response: Response, fallbackMs: number): number {
  const raw = response.headers.get("retry-after");
  if (!raw) return fallbackMs;
  const seconds = Number(raw.trim());
  if (!Number.isFinite(seconds) || seconds <= 0) return fallbackMs;
  return Math.min(
    MAX_RATE_LIMIT_DELAY_MS,
    Math.max(MIN_RATE_LIMIT_DELAY_MS, Math.ceil(seconds * 1000)),
  );
}

function parseSecretsList(body: unknown): {
  secrets: WorkspaceSecretSummary[];
  limit: number;
} | null {
  if (!body || typeof body !== "object") return null;
  const rawSecrets = (body as { secrets?: unknown }).secrets;
  if (!Array.isArray(rawSecrets)) return null;
  const secrets: WorkspaceSecretSummary[] = [];
  for (const item of rawSecrets) {
    const parsed = WorkspaceSecretSummary.safeParse(item);
    if (!parsed.success) return null;
    secrets.push(parsed.data);
  }
  const rawLimit = (body as { limit?: unknown }).limit;
  const limit =
    typeof rawLimit === "number" && Number.isInteger(rawLimit) && rawLimit >= 1
      ? rawLimit
      : MAX_WORKSPACE_SECRETS;
  return { secrets, limit };
}

export async function copyLocalWorkspaceSecrets(options: {
  workspaceId: string;
  input: CopyLocalWorkspaceSecretsInput;
  syncPaused: boolean;
  credentials: { serverUrl: string; email?: string };
  credentialGeneration: number;
  currentGeneration: () => number;
  normalizeServerUrl: (url: string) => string;
  store: Pick<LocalWorkspaceSecretStore, "canKeep" | "list" | "readSecretForExecution">;
  requestRelay: (path: string, init: RequestInit) => Promise<Response>;
  relay: Pick<RelayShareResponses, "endedSession" | "throwIfEnded">;
  refreshState: () => Promise<WorkspaceSecretsState>;
  onComplete?: () => void;
  sleep?: (ms: number) => Promise<void>;
  rateLimitMaxRetries?: number;
  rateLimitDefaultDelayMs?: number;
}): Promise<CopyLocalWorkspaceSecretsResult> {
  const {
    workspaceId,
    input,
    syncPaused,
    credentials,
    credentialGeneration,
    currentGeneration,
    normalizeServerUrl,
    store,
    requestRelay,
    relay,
    refreshState,
    onComplete,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    rateLimitMaxRetries = DEFAULT_RATE_LIMIT_MAX_RETRIES,
    rateLimitDefaultDelayMs = DEFAULT_RATE_LIMIT_DELAY_MS,
  } = options;

  if (currentGeneration() !== credentialGeneration) {
    throw new Error("Your account changed while dohc copied workspace secrets.");
  }
  if (normalizeServerUrl(credentials.serverUrl) !== normalizeServerUrl(input.expectedServerUrl)) {
    throw new Error("The destination server changed before secrets were copied. Try again.");
  }
  if (
    input.expectedAccountEmail !== undefined &&
    (credentials.email?.toLowerCase() ?? "") !== input.expectedAccountEmail.toLowerCase()
  ) {
    throw new Error("Your signed-in account changed before secrets were copied. Try again.");
  }
  if (!store.canKeep()) {
    throw new WorkspaceSecretStorageUnavailableError();
  }

  const localList = await store.list(workspaceId);
  const requested = new Set(input.names);
  const toCopy = localList.filter((item) => requested.has(item.name));
  const basePath = `/sync/${encodeURIComponent(workspaceId)}/secrets`;

  const existingResponse = await requestRelay(basePath, { method: "GET" });
  relay.throwIfEnded(existingResponse);
  if (currentGeneration() !== credentialGeneration) {
    throw new Error("Your account changed while dohc copied workspace secrets.");
  }
  if (existingResponse.status === 429) {
    throw new Error(RATE_LIMITED_MESSAGE);
  }
  if (existingResponse.status !== 200) {
    throw new Error("dohc could not read this workspace's server secrets before copying.");
  }
  const existingBody = await existingResponse.json().catch(() => undefined);
  const parsedExisting = parseSecretsList(existingBody);
  let latestSecrets: WorkspaceSecretSummary[] = parsedExisting?.secrets ?? [];
  let latestLimit = parsedExisting?.limit ?? MAX_WORKSPACE_SECRETS;
  const existingNames = new Set(latestSecrets.map((secret) => secret.name));

  const copied: string[] = [];
  const skipped: string[] = [];
  const failed: Array<{ name: string; error: string }> = [];

  for (let index = 0; index < toCopy.length; index += 1) {
    const item = toCopy[index]!;
    if (existingNames.has(item.name)) {
      skipped.push(item.name);
      continue;
    }
    if (currentGeneration() !== credentialGeneration) {
      failed.push({
        name: item.name,
        error: "Your account changed while copying secrets.",
      });
      break;
    }
    const localSecret = await store.readSecretForExecution(workspaceId, item.name);
    if (!localSecret) {
      failed.push({
        name: item.name,
        error: "Could not read this secret from this computer's keychain.",
      });
      continue;
    }
    if (currentGeneration() !== credentialGeneration) {
      failed.push({
        name: item.name,
        error: "Your account changed while copying secrets.",
      });
      break;
    }

    const payload = JSON.stringify(
      localSecret.summary.usage === "http-header"
        ? {
            mode: "create",
            usage: "http-header",
            value: localSecret.value,
            allowedHosts: localSecret.summary.allowedHosts,
          }
        : {
            mode: "create",
            usage: "http-url",
            value: localSecret.value,
          },
    );

    let response: Response;
    let body: unknown;
    let accountChangedDuringBackoff = false;
    try {
      let attempt = 0;
      while (true) {
        response = await requestRelay(`${basePath}/${encodeURIComponent(item.name)}`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: payload,
        });
        if (response.status !== 429 || attempt >= rateLimitMaxRetries) {
          break;
        }
        attempt += 1;
        const delayMs = parseRetryAfterMs(response, rateLimitDefaultDelayMs);
        await sleep(delayMs);
        if (currentGeneration() !== credentialGeneration) {
          accountChangedDuringBackoff = true;
          break;
        }
      }
      if (accountChangedDuringBackoff) {
        failed.push({
          name: item.name,
          error: "Your account changed while copying secrets.",
        });
        break;
      }
      body = await response!.json().catch(() => undefined);
    } catch (error) {
      failed.push({
        name: item.name,
        error:
          error instanceof Error
            ? error.message
            : "dohc could not reach your server to copy this secret.",
      });
      continue;
    }

    if (relay.endedSession(response!)) {
      if (copied.length === 0) {
        relay.throwIfEnded(response!);
      }
      failed.push({ name: item.name, error: SERVER_SESSION_ENDED });
      break;
    }

    const errorBody =
      body && typeof body === "object" ? (body as { code?: unknown; error?: unknown }) : undefined;

    if (response!.status === 200) {
      copied.push(item.name);
      existingNames.add(item.name);
      const updated = parseSecretsList(body);
      if (updated) {
        latestSecrets = updated.secrets;
        latestLimit = updated.limit;
      }
    } else if (response!.status === 409 && errorBody?.code === "workspace_secret_already_exists") {
      skipped.push(item.name);
      existingNames.add(item.name);
    } else if (response!.status === 429) {
      failed.push({ name: item.name, error: RATE_LIMITED_MESSAGE });
      for (let rest = index + 1; rest < toCopy.length; rest += 1) {
        const remaining = toCopy[rest]!;
        if (existingNames.has(remaining.name)) {
          skipped.push(remaining.name);
        } else {
          failed.push({ name: remaining.name, error: RATE_LIMITED_MESSAGE });
        }
      }
      break;
    } else {
      failed.push({
        name: item.name,
        error:
          typeof errorBody?.error === "string"
            ? errorBody.error
            : "dohc could not save this secret on your server.",
      });
    }
  }

  onComplete?.();

  let state: WorkspaceSecretsState;
  try {
    state = await refreshState();
  } catch {
    state = {
      kind: "ready",
      storage: "server",
      secrets: latestSecrets,
      limit: latestLimit,
      serverUrl: credentials.serverUrl,
      ...(credentials.email ? { accountEmail: credentials.email } : {}),
      ...(syncPaused ? { syncPaused: true as const } : {}),
      ...(localList.length > 0
        ? {
            localCopies: true as const,
            localCopyNames: localList.map((entry) => entry.name),
          }
        : {}),
    };
  }

  return { state, copied, skipped, failed };
}
