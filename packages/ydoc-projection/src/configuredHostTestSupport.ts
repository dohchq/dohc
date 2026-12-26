import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { expect } from "vitest";
import * as Y from "yjs";
import { BODY_SEQUENCE_FIELD } from "./bodySequenceStore.js";
import { fixturePolicy as policy } from "./liveValidationTestPolicy.js";
import {
  createLiveMarkdownRegistrationValidator,
  createLiveMarkdownJournalValidator,
} from "./liveDocumentValidation.js";
import { createEngineClient } from "../../workspace-engine-client/src/daemon/engineClient.js";
import {
  initializeRelayDeployment,
  openRelayDeployment,
} from "../../../services/sync-relay/src/relayDeployment.js";
import type {
  LiveHostConnectionCoordinate,
  SyncRelayStorage,
} from "../../../services/sync-relay/src/storage.js";

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export async function prepareHostProof(output: string, executable: string) {
  const root = mkdtempSync(join(resolve(output), "case-")),
    workspace = join(root, "workspace");
  mkdirSync(workspace);
  const seed = await createEngineClient({
    command: executable,
    authToken: "service-proof-seed",
    protocolVersion: 2,
    capabilities: ["core"],
    connectTimeoutMs: 30_000,
  });
  let mainVersionId: string;
  try {
    const opened = await seed.sendRequest({
      id: 1,
      method: "workspace.open",
      params: { rootDir: workspace, workspaceId: "workspace", captureMode: "none" },
      deadlineMs: 30_000,
    });
    const handle = (opened.result as { workspace: string }).workspace;
    const main = await seed.sendRequest({
      id: 2,
      method: "versions.ensureMain",
      workspace: handle,
      params: {},
      deadlineMs: 30_000,
    });
    mainVersionId = (main.result as { id: string }).id;
  } finally {
    seed.close();
    await seed.waitForExit();
  }
  expect(mainVersionId).toBeTruthy();
  const deploymentConfig = join(root, "deployment.json");
  const relayPath = join(root, "relay", "relay.sqlite");
  initializeRelayDeployment({
    configPath: deploymentConfig,
    relayPath,
    continuityDirectory: join(root, "continuity"),
  });
  const deployment = openRelayDeployment(deploymentConfig);
  return { root, workspace, mainVersionId, relayPath, deploymentConfig, deployment };
}

export function registerHostNote(
  storage: SyncRelayStorage,
  host: LiveHostConnectionCoordinate,
  mainVersionId: string,
  doc: Y.Doc,
) {
  const baseline = Y.encodeStateAsUpdate(doc);
  const document = {
    workspaceId: "workspace",
    mainVersionId,
    objectId: "object",
    lineageClaimId: hash(baseline),
  };
  const registration = createLiveMarkdownRegistrationValidator(policy)({
    document,
    currentPath: "docs/a.md",
    checkpoint: baseline,
  });
  if (registration.kind !== "accepted") throw new Error(JSON.stringify(registration));
  const e = registration.evidence;
  const markdown = Buffer.from("Hello\n");
  expect(hash(markdown)).toBe(e.projectedMarkdownSha256);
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
          payloadAfterPath: "docs/a.md",
          payloadAfterBlobSha256: e.projectedMarkdownSha256,
          payloadAfterContentKind: "text",
          payloadAfterByteLength: e.projectedMarkdownByteLength,
        }),
      },
    ],
  });
  expect(
    storage.registerLiveDocumentBaseline({
      host,
      evidence: e,
      baselineBytes: baseline,
      registeredAtMs: 3,
    }).kind,
  ).toBe("registered");
  storage.createShare({
    share: {
      shareId: "share",
      workspaceId: "workspace",
      granterUserId: "owner",
      selectorJson: JSON.stringify({ paths: ["docs"], versionId: null }),
      createdAtMs: 3,
    },
    grant: {
      grantId: "grant",
      shareId: "share",
      principalKind: "user",
      principalUserId: "reader",
      principalEmail: null,
      access: "edit",
      generation: 1,
      status: "active",
      createdAtMs: 3,
      revokedAtMs: null,
      parentGrantId: null,
    },
  });
  const actor = { kind: "owner", userId: "owner" } as const;
  const admit = (store: typeof storage, deliveryId: string) => {
    const before = Y.encodeStateVector(doc);
    doc.getMap("frontmatter").set("title", deliveryId);
    if (host.mode === "device") {
      const sequence = doc.getText(BODY_SEQUENCE_FIELD);
      sequence.insert(sequence.length, ` ${deliveryId}`, {});
    }
    const update = Y.encodeStateAsUpdate(doc, before);
    const current = store.resolveCurrentLiveDocumentBinding({ document, actor });
    const cut = store.readLiveUpdateJournalCut({ document });
    if (current.kind !== "current" || cut.kind !== "cut")
      throw new Error("Live authority unavailable.");
    const validation = createLiveMarkdownJournalValidator(policy)({
      document,
      currentPath: "docs/a.md",
      checkpoint: cut.cut.checkpoint.bytes,
      suffix: cut.cut.suffix.map((row) => row.bytes),
      candidate: update,
    });
    const accepted = store.commitLiveUpdateJournal({
      host: current.host,
      actor,
      expectedAuthority: current.authority,
      metadata: { deliveryId, updateDigest: hash(update), binding: current.binding },
      cutToken: cut.cut,
      validation,
      updateBytes: update,
      receivedAtMs: Date.now(),
    });
    expect(accepted.result.kind).toBe("accepted");
    return hash(update);
  };
  return { document, actor, admit };
}

export function relayDeviceFixture(root: string) {
  const relayConfig = join(root, "relay-device.json");
  writeFileSync(
    relayConfig,
    JSON.stringify({
      version: 1,
      workspaceIds: ["workspace"],
      maxQueuedBytes: 4_000_000,
      maxActiveDrains: 2,
      client: {
        aggregateBytes: 200_000_000,
        maxUploads: 2,
        connectTimeoutMs: 30_000,
        requestDeadlineMs: 30_000,
        maxFrameBytes: 1_048_576,
      },
    }),
  );
  const limits = {
    maxConnections: 4,
    maxHeaderBytes: 8192,
    maxCredentialBytes: 4096,
    maxPayloadBytes: 4096,
    maxPendingBytes: 4_000_000,
    maxFragments: 8,
    maxBufferedChunks: 16,
    handshakeTimeoutMs: 10_000,
    heartbeatIntervalMs: 500,
    heartbeatTimeoutMs: 10_000,
    closeTimeoutMs: 1000,
  };
  return { relayConfig, limits };
}
