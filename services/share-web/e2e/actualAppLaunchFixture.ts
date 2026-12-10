import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSyncRelayStorage } from "../../sync-relay/src/storage";
import { createSyncRelayHandler } from "../../sync-relay/src/server";
import { hashLinkBearer, hashLinkProfileSecret } from "../../sync-relay/src/linkSecurity";
import type { StorageContext } from "../../sync-relay/src/storage/context";
import {
  parseAppPublicationCandidate,
  type AppCollectionCapability,
} from "@dohc/security-contract/app-publication";
import { createShareWebApplication } from "../src/server";

export function actualAppLaunchFixture(
  script: Uint8Array,
  options: { appHosting?: boolean; collection?: boolean } = {},
) {
  const { appHosting = true, collection = false } = options;
  const root = mkdtempSync(join(tmpdir(), "dohc-app-launch-real-")),
    storage = openSyncRelayStorage(join(root, "relay.sqlite"));
  const key = "app-launch-fixture-key-with-more-than-thirty-two-bytes",
    exchangeKey = "app-launch-relay-exchange-key-with-more-than-thirty-two-bytes";
  const profile = "P".repeat(43),
    secret = "S".repeat(43),
    wrongSecret = "W".repeat(43),
    viewerOrigin = "https://viewer.example.com";
  const digest = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
  const limits = { maxFiles: 10, maxMetadataBytes: 16384, maxBundleBytes: 4096 };
  storage.workspaces.claim({ workspaceId: "w", ownerUserId: "owner", createdAtMs: 1 });
  for (const [grantId, link] of [
    ["g", secret],
    ["wrong", wrongSecret],
  ])
    storage.createFileLinkShare({
      share: {
        shareId: grantId!,
        workspaceId: "w",
        granterUserId: "owner",
        selectorJson: JSON.stringify({
          paths: collection ? ["app", "responses"] : ["app"],
          versionId: null,
        }),
        createdAtMs: 1,
      },
      grant: {
        grantId: grantId!,
        shareId: grantId!,
        principalKind: "link",
        principalUserId: null,
        principalEmail: null,
        access: "view",
        generation: 1,
        status: "active",
        createdAtMs: 1,
        revokedAtMs: null,
        parentGrantId: null,
      },
      credential: {
        credentialId: grantId!,
        grantId: grantId!,
        secretSealed: null,
        secretHash: hashLinkBearer(link!, key),
        generation: 1,
        mintedAtMs: 1,
        retiredAtMs: null,
      },
      guard: () => {},
    });
  const candidate = parseAppPublicationCandidate(
    {
      versionId: "main",
      appRoot: "app",
      entryPath: "app/index.js",
      packageMap: {},
      sourceRevision: "1".repeat(64),
      sourceDigest: "2".repeat(64),
      dependencyLockDigest: "3".repeat(64),
      bundleDigest: "4".repeat(64),
      buildDigest: "5".repeat(64),
      compilerIdentity: {
        recipe: "closed-esbuild",
        version: "0.28.1",
        binarySha256: "6".repeat(64),
      },
      inputs: [{ path: "app/index.js", sha256: digest(script), byteLength: script.byteLength }],
      dependencies: ["app/index.js"],
      files: [
        {
          path: "bundle.js",
          sha256: digest(script),
          byteLength: script.byteLength,
          contentType: "text/javascript; charset=utf-8",
        },
      ],
      capabilities: [],
    },
    limits,
  );
  const record = (domain: string, value: unknown) => digest(JSON.stringify([domain, value]));
  const schema = "fields:\n  destination:\n    type: select\n    options: [Tokyo, Manila]\n";
  const capability: AppCollectionCapability = {
    kind: "collection-create",
    collectionPath: "responses",
    schemaSha256: digest(schema),
    allowedFields: ["destination"],
    requiredFields: ["destination"],
    readFields: ["destination"],
  };
  if (collection) {
    candidate.capabilities = [capability];
    storage.putBlob({
      workspaceId: "w",
      sha256: digest(schema),
      content: Buffer.from(schema),
      createdAtMs: 1,
    });
    storage.appendLogBatch({
      workspaceId: "w",
      originId: "owner",
      ops: [
        {
          originSeq: 0,
          opKind: "moment.append",
          recordedAtMs: 1,
          payloadJson: JSON.stringify({
            momentId: "schema",
            versionId: "main",
            objectId: "schema",
            path: "responses/collection.yaml",
            recordedAtMs: 1,
            operation: "write",
            beforePresent: "null",
            payloadBeforeBlobSha256: null,
            payloadBeforePath: null,
            payloadAfterBlobSha256: digest(schema),
            payloadAfterPath: "responses/collection.yaml",
            payloadAfterContentKind: "text",
            payloadAfterByteLength: Buffer.byteLength(schema),
            metadata: { origin: "api" },
          }),
        },
      ],
    });
  }
  function publish(appRoot: string, sourceRevision = candidate.sourceRevision) {
    const entryPath = `${appRoot}/index.js`;
    const app = {
      ...candidate,
      sourceRevision,
      appRoot,
      entryPath,
      dependencies: [entryPath],
      inputs: candidate.inputs.map((input) => ({ ...input, path: entryPath })),
    };
    app.sourceDigest = record("dohc-app-source-v2", {
      entry: entryPath,
      files: app.inputs,
      packages: [],
    });
    app.dependencyLockDigest = record("dohc-app-dependencies-v1", app.inputs);
    app.bundleDigest = record("dohc-app-bundle-v1", app.files);
    app.buildDigest = record("dohc-app-build-v1", {
      sourceDigest: app.sourceDigest,
      dependencyLockDigest: app.dependencyLockDigest,
      compiler: app.compilerIdentity,
      bundleDigest: app.bundleDigest,
    });
    return storage.publishAppPublication({
      workspaceId: "w",
      shareId: "g",
      grantId: "g",
      generation: 1,
      ownerUserId: "owner",
      candidate: app,
      limits,
      nowMs: Date.now(),
      blobs: [{ sha256: digest(script), bytes: script }],
    });
  }
  const published = publish("app");
  if (collection)
    storage.approveAppCollection({
      workspaceId: "w",
      publicationId: published.publicationId,
      ownerUserId: "owner",
      limits,
      expectedAuthorityRevision: 1,
      capability,
    });
  const relay = createSyncRelayHandler({
    storage,
    appPublicationLimits: limits,
    ...(collection ? { appCollectionPolicy: { maxCreatesPerGrant: 5 } } : {}),
    linkKey: key,
    relayExchangeKey: exchangeKey,
    shareWebOrigin: viewerOrigin,
    resolveActor: () => {
      throw Error("App link requests must not resolve an account");
    },
  });
  const application = createShareWebApplication({
    relayUrl: "https://relay.example.org",
    publicRelayUrl: "https://relay.example.org",
    relayExchangeKey: exchangeKey,
    publicHosts: new Set(["viewer.example.com"]),
    newProfileSecret: () => profile,
    appLaunch: appHosting ? { viewerOrigin, appDomain: "example.net" } : undefined,
    fetchRelay: relay,
  });
  return {
    application,
    publish,
    moveApp(to: string) {
      const { db } = storage as StorageContext;
      db.prepare(
        "INSERT OR IGNORE INTO sync_relay_log(workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,relay_seq) VALUES ('w','owner',9000,'moment.append','{}',1,9000)",
      ).run();
      db.prepare("INSERT INTO sync_relay_current_files VALUES ('w','main',?,?,'text',9000)").run(
        `${to}/index.js`,
        digest(script),
      );
      storage.moveSharePath(
        "g",
        "owner",
        "app",
        to,
        storage.getShare("g")!.selectorJson,
        new Map([[`${to}/index.js`, digest(script)]]),
        Date.now(),
      );
    },
    publicationId: published.publicationId,
    secret,
    wrongSecret,
    blockProfile() {
      (storage as StorageContext).db
        .prepare(
          "INSERT INTO sync_relay_link_principals(principal_id,grant_id,mint_generation,profile_token_hash,created_at_ms,blocked_at_ms,storage_bytes) VALUES('blocked','g',1,?,1,2,1)",
        )
        .run(hashLinkProfileSecret(profile, key));
    },
    restore(publicationId: string, expectedAuthorityRevision: number) {
      storage.reactivateAppPublication({
        workspaceId: "w",
        ownerUserId: "owner",
        publicationId,
        expectedAuthorityRevision,
        limits,
        nowMs: Date.now(),
      });
    },
    withdraw() {
      storage.withdrawAppPublication({
        workspaceId: "w",
        publicationId: published.publicationId,
        ownerUserId: "owner",
        expectedAuthorityRevision: collection ? 2 : 1,
      });
    },
    close() {
      storage.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
