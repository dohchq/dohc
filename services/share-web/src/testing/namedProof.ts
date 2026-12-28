import { sha256Hex as hash } from "@dohc/workspace-core/hash";
import * as Y from "yjs";
import { createLiveMarkdownRegistrationValidator } from "../../../../packages/ydoc-projection/src/liveDocumentValidation.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect } from "vitest";
import type { Pool } from "pg";
import type { NamedLiveConfig } from "../../../sync-relay/src/relay.js";
import {
  initializeRelayDeployment,
  openRelayDeployment,
} from "../../../sync-relay/src/relayDeployment.js";
import { createEngineClient } from "../../../../packages/workspace-engine-client/src/daemon/engineClient.js";
import { createWorkspaceAuth } from "@dohc/workspace-auth/betterAuth";

// Explicit proof inputs, not product limits or release defaults.
export const validationPolicy = {
  maxStructVisits: 1_000_000,
  maxValueNodeVisits: 5_000_000,
  maxDecodedPayloadByteVisits: 100_000_000,
  maxStructClientGroupVisits: 1_000_000,
  maxDeleteClientGroupVisits: 1_000_000,
  maxDeleteIntervalVisits: 1_000_000,
  maxIndexOperations: 10_000_000,
};
export const frames = {
  receive: {
    maxFrameBytes: 65536,
    maxStateVectorBytes: 100000,
    maxUpdateBytes: 1000000,
    maxSyncBytes: 2000000,
  },
  maxQueuedBytes: 2000000,
  maxQueuedFrames: 64,
  maxControlBytes: 131072,
  maxControlFrames: 8,
  maxAssemblyBytes: 2000000,
};
export const browserLimits = {
  maxPendingRequests: 4,
  maxRequestBytes: 4096,
  maxResponseBytes: 8192,
  timeoutMs: 30000,
};
export const routeLimits = {
  maxConnections: 4,
  maxConnectionsPerWorkspace: 96,
  reservedOwnerConnections: 0,
  maxConnectionsPerSession: 3,
  maxConnectionsPerPrincipal: 3,
  maxConnectionsPerGrant: 4,
  maxBufferedBytes: 134217728,
  maxBufferedBytesPerPrincipal: 100663296,
  maxBufferedBytesPerShare: 134217728,
  maxBufferedBytesPerWorkspace: 134217728,
  maxPendingRequests: 4,
  maxRequestBytes: 4096,
  maxResponseBytes: 8192,
  maxPendingBytes: 2000000,
  maxFragments: 8,
  maxBufferedChunks: 64,
  upgradeTimeoutMs: 30000,
  idleTimeoutMs: 60000,
  drainTimeoutMs: 1000,
};

export const editorLimits = {
  provider: {
    frames,
    maxPendingUpdateBytes: 2000000,
    maxPendingUpdates: 4,
    maxDeliveryAttempts: 3,
  },
  maxHttpResponseBytes: 8192,
  maxSocketBufferedBytes: 2000000,
  connectTimeoutMs: 30000,
  sendTimeoutMs: 30000,
  drainPollMs: 10,
};
export const hostBounds = {
  maxClientVectorBytes: 100000,
  maxSyncOutputBytes: 1000000,
  maxAppliedUpdateBytes: 1000000,
  maxSubmissionBytes: 1000000,
  maxAdmissionBytes: 4000000,
};
const ticketLimits = { retainedTicketsPerPrincipalGrant: 4, expiredTicketCleanupBatchSize: 2 };

export function proofLiveConfig(
  transport: NamedLiveConfig["transport"],
  validate: NamedLiveConfig["validate"],
): NamedLiveConfig {
  return {
    tickets: ticketLimits,
    transport,
    frames,
    host: hostBounds,
    validation: validationPolicy,
    validate,
    maxListeners: 16,
  };
}

export function namedProofInputs(proof: "owner" | "named network") {
  const executable = process.env.DOHC_SERVICE_HOST_PROOF_BINARY
    ? resolve(process.env.DOHC_SERVICE_HOST_PROOF_BINARY)
    : undefined;
  const expectedHash = process.env.DOHC_SERVICE_HOST_PROOF_SHA256?.toLowerCase(),
    output = process.env.DOHC_SERVICE_HOST_PROOF_OUTPUT;
  if (!executable || !expectedHash || !output)
    throw new Error(`Pinned ${proof} proof binary, digest, and output are required.`);
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString || process.env.DOHC_REQUIRE_POSTGRES !== "1")
    throw new Error("Explicit POSTGRES_URL and DOHC_REQUIRE_POSTGRES=1 are required.");
  expect(hash(readFileSync(executable))).toBe(expectedHash);
  mkdirSync(output, { recursive: true });
  return { executable, expectedHash, output, connectionString };
}

export async function createProofAccounts(pool: Pool, audience: string) {
  const authOptions = {
    pool,
    baseURL: "https://auth.example.test",
    secret: "native-auth-proof-secret-at-least-32-characters",
    trustedOrigins: [audience],
    sendEmail: async () => undefined,
  };
  const auth = createWorkspaceAuth(authOptions),
    relayAuth = createWorkspaceAuth(authOptions);
  const password = "native-auth-proof-password-123";
  const users: { id: string; name: string; email: string }[] = [];
  for (const name of ["Alice", "Bob"]) {
    users.push(
      (
        await auth.api.signUpEmail({
          body: { email: `${name.toLowerCase()}@example.test`, password, name },
        })
      ).user,
    );
  }
  const ownerUser = (
    await auth.api.signUpEmail({ body: { email: "owner@example.test", password, name: "Owner" } })
  ).user;
  return { auth, relayAuth, ownerUser, password, users };
}

const seedTokens = {
  owner: "owner-proof-seed",
  "named network": "named-proof-seed",
  mcp: "mcp-proof-seed",
};

export async function seedProofWorkspace(
  executable: string,
  workspace: string,
  proof: keyof typeof seedTokens,
) {
  const seed = await createEngineClient({
    command: executable,
    env:
      proof === "owner"
        ? {
            ...process.env,
            DOHC_ENGINE_LIVE_HOST_CONFIG: undefined,
            DOHC_ENGINE_OWNER_HOST_CONFIG: undefined,
          }
        : undefined,
    authToken: seedTokens[proof],
    protocolVersion: 2,
    capabilities: ["core"],
    connectTimeoutMs: 30000,
  });
  try {
    const opened = await seed.sendRequest({
      id: 1,
      method: "workspace.open",
      params: { rootDir: workspace, workspaceId: "workspace", captureMode: "none" },
      deadlineMs: 30000,
    });
    const handle = (opened.result as { workspace: string }).workspace;
    const main = await seed.sendRequest({
      id: 2,
      method: "versions.ensureMain",
      workspace: handle,
      params: {},
      deadlineMs: 30000,
    });
    return (main.result as { id: string }).id;
  } finally {
    seed.close();
    await seed.waitForExit();
  }
}

export function initializeProofRelay(root: string) {
  const configPath = join(root, "deployment.json");
  initializeRelayDeployment({
    configPath,
    relayPath: join(root, "relay", "relay.sqlite"),
    continuityDirectory: join(root, "continuity"),
  });
  return configPath;
}

export function openProofRelay(configPath: string) {
  return openRelayDeployment(configPath, {
    liveTickets: { ...ticketLimits, now: Date.now },
  });
}

export function createProofDeployment(root: string, workspace: string, executable: string) {
  const configPath = initializeProofRelay(root);
  const deployment = openProofRelay(configPath);
  const serviceConfig = join(root, "service.json");
  writeFileSync(
    serviceConfig,
    JSON.stringify({
      version: 1,
      engineExecutable: executable,
      hostId: "service",
      instanceId: "instance",
      workspaces: [{ root: workspace, workspaceId: "workspace", maxRegistrations: 8 }],
      settlement: { maxApplicationsPerSettlement: 8 },
      sync: {
        policy: {
          maxClientVectorBytes: 100000,
          maxHostVectorBytes: 100000,
          maxOutputBytes: 1000000,
          maxReadBytes: 4000000,
        },
        workingReserveBytes: 4000000,
      },
      ingress: {
        aggregateBytes: 512 * 1024 * 1024,
        applicationWorkingReserveBytes: 8 * 1024 * 1024,
        maxUploads: 4,
        uploadDeadlineMs: 30000,
      },
      client: {
        aggregateBytes: 200000000,
        maxUploads: 4,
        connectTimeoutMs: 30000,
        requestDeadlineMs: 30000,
      },
    }),
  );
  return { deployment, serviceConfig, configPath };
}

type ProofStorage = ReturnType<typeof openRelayDeployment>["storage"];

export function provisionProofWorkspace(storage: ProofStorage, ownerUserId: string) {
  expect(
    storage.workspaces.claim({
      workspaceId: "workspace",
      ownerUserId,
      createdAtMs: 1,
    }),
  ).toBe("created");
  expect(
    storage.provisionLiveHostControl({
      mode: "service",
      hostId: "service",
      updatedAtMs: 1,
      guard: storage.captureStanding(),
    }).ok,
  ).toBe(true);
}

// The browser starts from Markdown alone. Desktop and multi-device owners also replay
// the initial Y.Doc update from the relay log.
export function registerProofDocument(
  storage: ProofStorage,
  host: Parameters<ProofStorage["registerLiveDocumentBaseline"]>[0]["host"],
  ownerDoc: Y.Doc,
  mainVersionId: string,
  history: "markdown" | "markdown-and-ydoc",
) {
  const baseline = Y.encodeStateAsUpdate(ownerDoc),
    document = {
      workspaceId: "workspace",
      mainVersionId,
      objectId: "object",
      lineageClaimId: hash(baseline),
    };
  const registration = createLiveMarkdownRegistrationValidator(validationPolicy)({
    document,
    currentPath: "docs/a.md",
    checkpoint: baseline,
  });
  if (registration.kind !== "accepted") throw new Error(JSON.stringify(registration));
  const evidence = registration.evidence,
    markdown = Buffer.from("Hello\n");
  expect(hash(markdown)).toBe(evidence.projectedMarkdownSha256);
  storage.putBlob({
    workspaceId: "workspace",
    sha256: hash(markdown),
    content: markdown,
    createdAtMs: 2,
  });
  storage.appendLogBatch({
    workspaceId: "workspace",
    originId: "owner",
    ops: [
      {
        originSeq: 0,
        opKind: "moment.append",
        recordedAtMs: 2,
        payloadJson: JSON.stringify({
          objectId: "object",
          momentId: "baseline",
          versionId: mainVersionId,
          recordedAtMs: 2,
          operation: "write",
          path: "docs/a.md",
          ...(history === "markdown-and-ydoc" && {
            metadata: { origin: "sync" },
            beforePresent: "absent",
          }),
          payloadAfterPath: "docs/a.md",
          payloadAfterBlobSha256: evidence.projectedMarkdownSha256,
          payloadAfterContentKind: "text",
          payloadAfterByteLength: evidence.projectedMarkdownByteLength,
        }),
      },
    ],
  });
  if (history === "markdown-and-ydoc") {
    storage.putBlob({
      workspaceId: "workspace",
      sha256: hash(baseline),
      content: baseline,
      createdAtMs: 2,
    });
    storage.appendLogBatch({
      workspaceId: "workspace",
      originId: "owner",
      ops: [
        {
          originSeq: 1,
          opKind: "ydoc.update",
          recordedAtMs: 2,
          payloadJson: JSON.stringify({
            versionId: mainVersionId,
            objectId: "object",
            path: "docs/a.md",
            contentKind: "richdoc",
            updateBlobSha256: hash(baseline),
            lineageClaimId: hash(baseline),
            isBaseState: true,
          }),
        },
      ],
    });
  }
  expect(
    storage.registerLiveDocumentBaseline({
      host,
      evidence,
      baselineBytes: baseline,
      registeredAtMs: 3,
    }).kind,
  ).toBe("registered");
  return { document, baseline };
}

export function grantProofShares(
  storage: ProofStorage,
  ownerUser: { id: string },
  users: { id: string }[],
) {
  for (const [index, user] of users.entries())
    storage.createShare({
      share: {
        shareId: `share-${index}`,
        workspaceId: "workspace",
        granterUserId: ownerUser.id,
        selectorJson: JSON.stringify({ paths: ["docs"], versionId: null }),
        createdAtMs: 3,
      },
      grant: {
        grantId: `grant-${index}`,
        shareId: `share-${index}`,
        principalKind: "user",
        principalUserId: user.id,
        principalEmail: null,
        access: "edit",
        generation: 1,
        status: "active",
        createdAtMs: 3,
        revokedAtMs: null,
        parentGrantId: null,
      },
    });
}
