import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  APP_PUBLICATION_MAX_REQUEST_BYTES,
  parseAppPublicationCandidate,
} from "@dohc/security-contract/app-publication";
import { type DatasetDefinition } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { generateDatasetSchema } from "../workspaces/datasetGenerator";
import { APP_PUBLICATION_LIMITS } from "../workspaces/ownerAppPublication";
import { compileClosedApp } from "../workspaces/closedAppCompiler";
import { WORKSPACE_NOT_SYNCED } from "./errorWords";
import { localOwnerCliCaller } from "./localOwnerAppPublication";
import { createOwnerAppPublicationHandler } from "./ownerAppPublicationIpc";
import { OwnerAppPublicationResult } from "./ownerAppPublicationContract";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const manifest = (extra: object = {}) =>
  Buffer.from(
    JSON.stringify({ entryPath: "index.js", inputs: ["index.js"], packageMap: {}, ...extra }),
  );
const collection = {
  kind: "collection-create",
  collectionPath: "responses",
  allowedFields: ["name"],
  requiredFields: ["name"],
  readFields: ["name"],
};
const verified = {
  kind: "frontendVerified",
  ok: true,
  stage: "complete",
  target: { kind: "candidate", appRoot: "app" },
  startupOk: true,
  stepsOk: true,
  handshake: { delivered: true, messageCount: 1 },
  brokerCalls: [],
  steps: [],
  diagnostics: [],
  externalRequestsBlocked: 0,
};

type Publication = {
  publicationId: string;
  candidate: ReturnType<typeof parseAppPublicationCandidate>;
  active: boolean;
  pendingActivation?: true;
  authorityRevision: number;
  createdAtMs: number;
  shareId: string;
  grantId: string;
  generation: number;
  collectionCapability: unknown;
  operatorTakedown?: { actor: "operator"; disabledAtMs: number; reason: string };
};

/** A relay that keeps links and publications, as the server does for one owner. */
function fakeRelay() {
  const links: Array<{ shareId: string; grantId: string; operationId: string }> = [];
  const publications = new Map<string, Publication>();
  const datasetArtifacts = new Map<string, unknown>();
  const bindings = new Map<string, Set<string>>();
  const calls: string[] = [];
  const bodies: Array<{ method: string; path: string; body: unknown }> = [];
  let clock = 0;
  let held = false;
  let omitDatasetBindings = false;
  const conflict = (message: string) => Object.assign(new Error(message), { status: 409 });
  const owner = (row: Publication) => ({
    workspaceId: "w",
    ownerUserId: "owner",
    shareId: row.shareId,
    grantId: row.grantId,
    generation: row.generation,
  });
  const live = (grantId: string, appRoot: string) =>
    [...publications.values()]
      .filter((row) => row.active && row.grantId === grantId && row.candidate.appRoot === appRoot)
      .sort((a, b) => b.createdAtMs - a.createdAtMs)[0];
  const activate = (row: Publication) => {
    for (const other of publications.values())
      if (other.grantId === row.grantId && other.candidate.appRoot === row.candidate.appRoot)
        other.active = false;
    row.active = true;
    delete row.pendingActivation;
  };
  const relay = vi.fn(async (_credentials: unknown, path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const cleanPath = path.split("?")[0]!;
    calls.push(`${method} ${cleanPath}`);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    bodies.push({ method, path: cleanPath, body });
    const parts = cleanPath.split("/");
    const [, , , resource, id, action, subAction] = parts;
    if (resource === "datasets" && id && action === "artifacts") {
      const artifact = datasetArtifacts.get(id);
      if (!artifact) throw new Error(`missing dataset artifact ${id}`);
      return artifact;
    }
    if (resource === "shares") {
      if (method === "GET")
        return {
          ok: true,
          supportedLinkAccess: ["view", "comment"],
          independentGrants: [],
          links: links.map((link) => ({
            ...link,
            generation: 1,
            status: "active",
            revokedAtMs: null,
            selector: { paths: ["app"], versionId: null },
            createdAtMs: 1,
            lastUsedAtMs: null,
            url: null,
            urlIssuedAtMs: null,
            dependents: [],
            access: "view",
          })),
        };
      let link = links.find((value) => value.operationId === body.operationId);
      if (!link) {
        const n = links.length + 1;
        link = { shareId: `s${n}`, grantId: `g${n}`, operationId: body.operationId };
        links.push(link);
      }
      return {
        ok: true,
        workspaceId: "w",
        shareId: link.shareId,
        grantId: link.grantId,
        access: "view",
        selector: { paths: body.paths, versionId: null },
        url: `https://share.example/${link.shareId}#secret`,
      };
    }
    if (resource === "blobs") return { missing: body.sha256s };
    if (resource !== "app-publications") throw new Error(`unexpected ${path}`);
    if (!id) {
      if (method === "GET") {
        const appRoot = new URLSearchParams(path.split("?")[1]).get("appRoot");
        return {
          nextCursor: null,
          publications: [...publications.values()]
            .filter((row) => !row.pendingActivation && row.candidate.appRoot === appRoot)
            .map((row) => {
              const datasetCapabilities = row.candidate.capabilities.filter(
                (cap) => cap.kind === "dataset",
              );
              const bound = bindings.get(row.publicationId);
              return {
                publicationId: row.publicationId,
                authorityRevision: row.authorityRevision,
                createdAtMs: row.createdAtMs,
                audience: "link",
                shareId: row.shareId,
                grantId: row.grantId,
                active: row.active,
                linkCurrent: true,
                collectionCapability: row.collectionCapability,
                datasetCapabilities,
                ...(omitDatasetBindings
                  ? {}
                  : {
                      datasetBindings: datasetCapabilities.map((cap) => ({
                        datasetId: cap.datasetId,
                        active: bound?.has(cap.datasetId) ?? false,
                      })),
                    }),
                manifestUnavailable: false,
                appRoot: row.candidate.appRoot,
                sourceRevision: row.candidate.sourceRevision,
                ...(row.operatorTakedown ? { operatorTakedown: row.operatorTakedown } : {}),
              };
            }),
        };
      }
      if (held) throw conflict("The server operator stopped your account from publishing apps.");
      const candidate = parseAppPublicationCandidate(body.candidate, APP_PUBLICATION_LIMITS);
      const datasetIds = candidate.capabilities.flatMap((cap) =>
        cap.kind === "dataset" ? [cap.datasetId] : [],
      );
      if (body.requireActiveBindingsFrom) {
        const prior = bindings.get(body.requireActiveBindingsFrom);
        if (datasetIds.some((datasetId) => !prior?.has(datasetId)))
          throw conflict(
            "Collection access changed while deploying. Review and approve the app again.",
          );
      }
      const head = live(body.grantId, candidate.appRoot);
      if ((head?.publicationId ?? null) !== body.expectedCurrentPublicationId)
        throw conflict("Someone shared another version of this app first.");
      const pending = datasetIds.length > 0 && body.requireActiveBindingsFrom !== undefined;
      const row: Publication = {
        publicationId: hash(`${JSON.stringify(candidate)}:${++clock}`),
        candidate,
        active: false,
        ...(pending ? { pendingActivation: true as const } : {}),
        authorityRevision: 1,
        createdAtMs: clock,
        shareId: body.shareId,
        grantId: body.grantId,
        generation: body.expectedGrantGeneration,
        collectionCapability: null,
      };
      publications.set(row.publicationId, row);
      if (!pending) activate(row);
      return { ...row, owner: owner(row) };
    }
    const row = publications.get(id)!;
    if (method === "GET") return { ...row, owner: owner(row) };
    if (action === "backend" && subAction === "activate") {
      const datasetIds = row.candidate.capabilities.flatMap((cap) =>
        cap.kind === "dataset" ? [cap.datasetId] : [],
      );
      if (body.requireActiveBindingsFrom) {
        const prior = bindings.get(body.requireActiveBindingsFrom);
        if (datasetIds.some((datasetId) => !prior?.has(datasetId)))
          throw conflict(
            "Collection access changed while deploying. Review and approve the app again.",
          );
      }
      bindings.set(id, new Set(datasetIds));
      activate(row);
      return { publicationId: id, authorityRevision: row.authorityRevision, datasetIds };
    }
    if (action === "collection-approval") {
      row.collectionCapability = body.capability;
      return {
        publicationId: id,
        authorityRevision: ++row.authorityRevision,
        capability: body.capability,
      };
    }
    if (action === "reactivate") {
      if (held) throw conflict("The server operator stopped your account from publishing apps.");
      row.authorityRevision++;
      activate(row);
      return { ...row, owner: owner(row) };
    }
    throw new Error(`unexpected ${method} ${path}`);
  });
  return {
    relay,
    links,
    publications,
    datasetArtifacts,
    bindings,
    calls,
    bodies,
    hold() {
      held = true;
    },
    setOmitDatasetBindings(value: boolean) {
      omitDatasetBindings = value;
    },
    mutations: () => calls.filter((call) => !call.startsWith("GET") && !call.includes("/blobs/")),
  };
}

function harness(
  options: {
    room?: boolean;
    fromWindow?: true;
    synced?: boolean;
    server?: ReturnType<typeof fakeRelay>;
    compile?: typeof compileClosedApp;
  } = {},
) {
  const source = new Map<string, Uint8Array>([
    ["app/app.publish.json", manifest()],
    ["app/index.js", Buffer.from("document.body.textContent='v1';")],
  ]);
  const server = options.server ?? fakeRelay();
  const controller = new AbortController();
  const workspace = { workspaceId: "w", shareView: undefined as unknown };
  const adapter = sourceCaptureAdapter(source);
  const verify = vi.fn(async () => verified);
  const handler = createOwnerAppPublicationHandler({
    callerKey: localOwnerCliCaller,
    ...(options.fromWindow ? { fromWindow: options.fromWindow } : {}),
    inRoom: () => options.room === true,
    withWorkspaceOperation: (_caller: string, _workspaceId, work) =>
      work({ workspace, signal: controller.signal, scope: "cli", assertCurrent() {} }),
    remoteForWorkspace: async () => {
      if (options.synced === false)
        throw Object.assign(new Error("Sync this workspace before sharing."), {
          code: WORKSPACE_NOT_SYNCED,
        });
      return {
        credentials: {
          serverUrl: "https://account.example",
          relayUrl: "https://relay.example",
          userId: "owner",
          token: "test-only",
          email: "owner@example.test",
        },
        credentialGeneration: 1,
      };
    },
    currentCredentialGeneration: () => 1,
    sharesChanged() {},
    flushCapture: async () => ({ deferredWrites: [] }),
    withAdapter: async (_workspace, work) => work(adapter),
    compile: options.compile ?? compileClosedApp,
    relayJson: server.relay,
    relayJsonOrUnavailable: async (credentials, path, init) => ({
      kind: "success",
      body: await server.relay(credentials, path, init),
    }),
    upload: async () => {},
    localPublication: async (input) =>
      input.action === "verifyFrontend" ? OwnerAppPublicationResult.parse(await verify()) : null,
  });
  const call = async (input: object) =>
    OwnerAppPublicationResult.parse(await handler("w", { workspaceId: "w", ...input }));
  const operationId = randomUUID();
  const deploy = (input: object = {}) =>
    call({ action: "deploy", appRoot: "app", operationId, ...input });
  const confirm = async (result: OwnerAppPublicationResult, action = "deploy") => {
    if (result.kind !== "deployReview") throw new Error(`expected a review, got ${result.kind}`);
    return call({
      action,
      appRoot: "app",
      ...(action === "deploy" ? { operationId } : {}),
      approvalId: result.approvalId,
      candidateDigest: result.candidateDigest,
    });
  };
  /** Publishes the app's current source as its first version, after the owner's yes. */
  const publishFirst = async () => {
    const published = await confirm(await deploy());
    if (published.kind !== "deployed") throw new Error("not deployed");
    return published;
  };
  const edit = (text: string) => source.set("app/index.js", Buffer.from(text));
  return { source, server, verify, call, deploy, confirm, publishFirst, edit, operationId };
}

describe("deploy", () => {
  it("guides an unsynced home to a server before verifying anything", async () => {
    const h = harness({ synced: false });
    expect(await h.deploy()).toMatchObject({
      kind: "needsSync",
      reason: expect.stringContaining("dohc Drive"),
    });
    expect(await h.call({ action: "rollback", appRoot: "app" })).toMatchObject({
      kind: "needsSync",
    });
    expect(h.verify).not.toHaveBeenCalled();
    expect(h.server.calls).toEqual([]);
  });

  it("reviews a first publication locally and creates its link only once the owner confirms", async () => {
    const h = harness();
    const review = await h.deploy();
    expect(review).toMatchObject({
      kind: "deployReview",
      reason: "firstPublish",
      review: { appRoot: "app", sourcePaths: ["app/app.publish.json", "app/index.js"] },
    });
    expect(review).not.toHaveProperty("review.audience");
    expect(h.verify).toHaveBeenCalledTimes(1);
    expect(h.server.mutations()).toEqual([]);
    if (review.kind !== "deployReview") throw new Error("no review");
    // The review is deploy's to confirm, so approve can't publish it to the whole workspace.
    await expect(
      h.call({
        action: "approve",
        approvalId: review.approvalId,
        candidateDigest: review.candidateDigest,
      }),
    ).rejects.toThrow("Confirm this review with deploy");
    await expect(
      h.call({
        action: "deploy",
        appRoot: "app",
        operationId: randomUUID(),
        approvalId: review.approvalId,
        candidateDigest: review.candidateDigest,
      }),
    ).rejects.toThrow("changed since its review");
    const deployed = await h.confirm(review);
    const [publication] = h.server.publications.values();
    expect(deployed).toEqual({
      kind: "deployed",
      first: true,
      publicationId: publication!.publicationId,
      authorityRevision: 1,
      previousPublicationId: null,
      appQuery: `?app=${publication!.publicationId}`,
      appUrl: "https://share.example/s1#secret",
      access: "view",
      bearerWarning: expect.stringContaining("bearer credential"),
      verification: { ok: true, diagnostics: [] },
    });
    expect(h.server.mutations()).toEqual([
      "POST /sync/w/shares/links",
      "POST /sync/w/app-publications",
    ]);
    await expect(h.confirm(review)).rejects.toThrow("expired");
  });

  it.each([
    ["accepts an app that fills the size limit with its link's fields", 0],
    ["refuses an app its link's fields push over the size limit, before making the link", 1],
  ])("%s", async (_name, over) => {
    const small = harness();
    await small.publishFirst();
    const published = small.server.bodies.find(
      ({ method, path }) => method === "POST" && path.endsWith("/app-publications"),
    );
    // The server gives a new link two UUIDs.
    const body = { ...(published!.body as object), shareId: randomUUID(), grantId: randomUUID() };
    const padding =
      APP_PUBLICATION_MAX_REQUEST_BYTES + over - Buffer.byteLength(JSON.stringify(body));
    const h = harness({
      compile: async (...input) => {
        const built = await compileClosedApp(...input);
        built.compiler.version += "x".repeat(padding);
        return built;
      },
    });
    if (over) await expect(h.deploy()).rejects.toThrow("supported publication size");
    else await expect(h.deploy()).resolves.toMatchObject({ kind: "deployReview" });
    expect(h.server.links).toEqual([]);
  });

  it("refuses to deploy an app that fails verification", async () => {
    const h = harness();
    h.verify.mockResolvedValueOnce({
      ...verified,
      ok: false,
      stage: "runtime",
      diagnostics: [
        { code: "page_exception", severity: "error", remedy: "Fix the error the page throws." },
      ] as never,
    });
    await expect(h.deploy()).rejects.toThrow(
      "failed verifyFrontend at runtime: page_exception. Fix the error the page throws.",
    );
    expect(h.server.mutations()).toEqual([]);
  });

  it("updates a live app in one call without the bearer link, and skips an unchanged one", async () => {
    const h = harness();
    const first = await h.publishFirst();
    h.edit("document.body.textContent='v2';");
    const updated = await h.deploy();
    expect(updated).toMatchObject({
      kind: "deployed",
      first: false,
      previousPublicationId: first.publicationId,
      access: "view",
    });
    expect(updated).not.toHaveProperty("appUrl");
    expect(updated).not.toHaveProperty("bearerWarning");
    if (updated.kind !== "deployed") throw new Error("not deployed");
    expect(updated.appQuery).toBe(`?app=${updated.publicationId}`);
    expect(h.server.links).toHaveLength(1);
    const before = h.server.mutations().length;
    expect(await h.deploy()).toMatchObject({
      kind: "deployed",
      unchanged: true,
      publicationId: updated.publicationId,
    });
    expect(h.server.mutations()).toHaveLength(before);
  });

  it("asks for review when an update widens the app's access", async () => {
    const h = harness();
    await h.publishFirst();
    h.source.set("app/app.publish.json", manifest({ collection }));
    h.source.set(
      "app/responses/collection.yaml",
      Buffer.from("fields:\n  name:\n    type: text\n"),
    );
    const before = h.server.mutations().length;
    const review = await h.deploy();
    expect(review).toMatchObject({ kind: "deployReview", reason: "capabilitiesChanged" });
    expect(h.server.mutations()).toHaveLength(before);
    expect(await h.confirm(review)).toMatchObject({ kind: "deployed", first: false });
    expect(h.server.mutations().slice(before)).toEqual([
      "POST /sync/w/app-publications",
      expect.stringMatching(/collection-approval$/),
    ]);
  });

  it("asks for review when the owner revoked the live Collection approval, though the app is unchanged", async () => {
    const h = harness();
    h.source.set("app/app.publish.json", manifest({ collection }));
    h.source.set(
      "app/responses/collection.yaml",
      Buffer.from("fields:\n  name:\n    type: text\n"),
    );
    const first = await h.publishFirst();
    h.server.publications.get(first.publicationId)!.collectionCapability = null;
    const before = h.server.mutations().length;
    expect(await h.deploy()).toMatchObject({
      kind: "deployReview",
      reason: "collectionAuthorityChanged",
    });
    h.edit("document.body.textContent='v2';");
    expect(await h.deploy()).toMatchObject({
      kind: "deployReview",
      reason: "collectionAuthorityChanged",
    });
    expect(h.server.mutations()).toHaveLength(before);
  });

  it("always asks for review of likely secrets", async () => {
    const h = harness();
    await h.publishFirst();
    h.source.set("app/app.publish.json", manifest({ inputs: ["index.js", "config.js"] }));
    h.source.set("app/config.js", Buffer.from(`export const key = 'ghp_${"a".repeat(36)}';`));
    const before = h.server.mutations().length;
    expect(await h.deploy()).toMatchObject({
      kind: "deployReview",
      reason: "likelySecrets",
      likelySecrets: [{ path: "app/config.js", prefix: "ghp_" }],
    });
    expect(h.server.mutations()).toHaveLength(before);
  });

  it("refuses an app that uses a workspace secret for outside services, even from the window", async () => {
    const h = harness({ fromWindow: true });
    h.source.set(
      "app/app.publish.json",
      manifest({
        external: {
          usage: {
            method: "GET",
            url: "https://api.example.com/usage",
            secret: { name: "EXAMPLE_KEY", header: "X-Api-Key" },
          },
        },
      }),
    );
    await expect(h.deploy()).rejects.toThrow("Share it in the dohc window");
    expect(h.server.mutations()).toEqual([]);
  });

  it("refuses an update when another device changed the live version", async () => {
    const h = harness();
    const first = await h.publishFirst();
    h.edit("document.body.textContent='v2';");
    await expect(h.deploy({ expectedCurrentPublicationId: "f".repeat(64) })).rejects.toThrow(
      "Another device or agent changed",
    );
    // Another device publishes between the review and its confirmation.
    h.source.set("app/app.publish.json", manifest({ collection }));
    h.source.set(
      "app/responses/collection.yaml",
      Buffer.from("fields:\n  name:\n    type: text\n"),
    );
    const review = await h.deploy({ expectedCurrentPublicationId: first.publicationId });
    expect(review).toMatchObject({ kind: "deployReview", reason: "capabilitiesChanged" });
    const live = h.server.publications.get(first.publicationId)!;
    h.server.publications.set("d".repeat(64), {
      ...live,
      publicationId: "d".repeat(64),
      createdAtMs: 100,
    });
    live.active = false;
    const before = h.server.mutations().length;
    await expect(h.confirm(review)).rejects.toThrow("Another device or agent changed");
    expect(h.server.mutations()).toHaveLength(before);
  });

  it("refuses to guess between two live links", async () => {
    const h = harness();
    const first = await h.publishFirst();
    const row = h.server.publications.get(first.publicationId)!;
    h.server.publications.set("e".repeat(64), {
      ...row,
      publicationId: "e".repeat(64),
      shareId: "s9",
      grantId: "g9",
    });
    await expect(h.deploy()).rejects.toThrow(
      "This app is live on 2 links (s1/g1, s9/g9). Name one with shareId and grantId.",
    );
    h.edit("document.body.textContent='v2';");
    expect(await h.deploy({ shareId: "s1", grantId: "g1" })).toMatchObject({
      kind: "deployed",
      previousPublicationId: first.publicationId,
    });
  });
});

describe("rollback", () => {
  async function threeVersions() {
    const h = harness();
    const v1 = await h.publishFirst();
    h.edit("document.body.textContent='v2';");
    const v2 = await h.deploy();
    h.edit("document.body.textContent='v3';");
    const v3 = await h.deploy();
    if (v2.kind !== "deployed" || v3.kind !== "deployed") throw new Error("not deployed");
    return { h, v1, v2, v3 };
  }

  it("restores the newest earlier version the operator didn't disable, through owner review", async () => {
    const { h, v1, v2, v3 } = await threeVersions();
    h.server.publications.get(v2.publicationId)!.operatorTakedown = {
      actor: "operator",
      disabledAtMs: 1,
      reason: "abuse",
    };
    // Rollback can't prove the stored bundle is free of likely secrets from this computer, so
    // every rollback routes through an owner review.
    const review = await h.call({ action: "rollback", appRoot: "app" });
    expect(review).toMatchObject({ kind: "deployReview", reason: "likelySecrets" });
    expect(await h.confirm(review, "rollback")).toEqual({
      kind: "rolledBack",
      publicationId: v1.publicationId,
      authorityRevision: 2,
      replacedPublicationId: v3.publicationId,
      appQuery: `?app=${v1.publicationId}`,
    });
    expect(h.server.publications.get(v1.publicationId)!.active).toBe(true);
    expect(h.server.publications.get(v3.publicationId)!.active).toBe(false);
  });

  it("refuses a Room agent's rollback when the stored bundle's secret state is unknown", async () => {
    const owner = harness();
    await owner.publishFirst();
    owner.edit("document.body.textContent='v2';");
    const v2 = await owner.deploy();
    if (v2.kind !== "deployed") throw new Error("not deployed");
    const room = harness({ room: true, server: owner.server });
    const before = room.server.mutations().length;
    await expect(room.call({ action: "rollback", appRoot: "app" })).rejects.toThrow(
      "A Room agent can't publish this: likelySecrets",
    );
    expect(room.server.mutations()).toHaveLength(before);
  });

  it("refuses while publishing is held or the live version moved", async () => {
    const { h, v2, v3 } = await threeVersions();
    await expect(
      h.call({
        action: "rollback",
        appRoot: "app",
        expectedCurrentPublicationId: v2.publicationId,
      }),
    ).rejects.toThrow("Another device or agent changed");
    h.server.hold();
    // The review arrives first, then approve on the held server refuses.
    const review = await h.call({ action: "rollback", appRoot: "app" });
    if (review.kind !== "deployReview") throw new Error("expected review");
    await expect(h.confirm(review, "rollback")).rejects.toThrow(
      "stopped your account from publishing apps",
    );
    expect(h.server.publications.get(v3.publicationId)!.active).toBe(true);
  });

  it("asks for review when rolling back to an earlier version with unknown secrets", async () => {
    const h = harness();
    h.source.set("app/app.publish.json", manifest({ collection }));
    h.source.set(
      "app/responses/collection.yaml",
      Buffer.from("fields:\n  name:\n    type: text\n"),
    );
    const v1 = await h.publishFirst();
    h.source.set("app/app.publish.json", manifest());
    const v2 = await h.confirm(await h.deploy());
    if (v2.kind !== "deployed") throw new Error("not deployed");
    const review = await h.call({ action: "rollback", appRoot: "app" });
    // Likely-secrets review wins over capabilitiesChanged: the stored bundle was never scanned
    // on this computer, so the owner confirms before reactivating it.
    expect(review).toMatchObject({ kind: "deployReview", reason: "likelySecrets" });
    expect(await h.confirm(review, "rollback")).toMatchObject({
      kind: "rolledBack",
      publicationId: v1.publicationId,
      replacedPublicationId: v2.publicationId,
    });
  });
});

describe("first-publish review", () => {
  it("exposes signIn on a first-publish review when the candidate signs in", async () => {
    const h = harness();
    h.source.set("app/app.publish.json", manifest({ signIn: true }));
    const review = await h.deploy();
    expect(review).toMatchObject({
      kind: "deployReview",
      reason: "firstPublish",
      review: { signIn: true },
    });
    expect(h.server.mutations()).toEqual([]);
  });

  it("refuses a first-publish confirmation whose source changed between review and confirm", async () => {
    const h = harness();
    const review = await h.deploy();
    if (review.kind !== "deployReview") throw new Error("no review");
    h.edit("document.body.textContent='v2-after-review';");
    await expect(h.confirm(review)).rejects.toThrow("changed since its review");
    // No link was created.
    expect(h.server.links).toHaveLength(0);
    expect(h.server.mutations().filter((call) => call.includes("/shares/links"))).toEqual([]);
  });
});

describe("dataset linkReads, schema migrations, and binding authority", () => {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  function setupDatasetApp(
    h: ReturnType<typeof harness>,
    options: { revision?: number; includeRead?: boolean; includeNameField?: boolean } = {},
  ) {
    const rev = options.revision ?? 1;
    const includeRead = options.includeRead ?? true;
    const includeNameField = options.includeNameField ?? true;
    const fields: DatasetDefinition["tables"][number]["fields"] = [
      {
        fieldId: id(3),
        name: "ID",
        sqlColumn: "id",
        type: "text",
        required: true,
        unique: true,
      },
      {
        fieldId: id(4),
        name: "Title",
        sqlColumn: "title",
        type: "text",
        required: true,
        unique: false,
      },
      ...(includeNameField
        ? [
            {
              fieldId: id(7),
              name: "Name",
              sqlColumn: "name",
              type: "text" as const,
              required: false,
              unique: false,
            },
          ]
        : []),
    ];
    const definition: DatasetDefinition = {
      formatVersion: 1,
      datasetId: id(1),
      name: "Responses",
      schemaPath: "private/schema.sql",
      operationsPath: "private/actions.js",
      tables: [
        {
          tableId: id(2),
          name: "Responses",
          sqlName: "responses",
          primaryKey: "id",
          fields,
        },
      ],
      operations: [
        {
          operationId: id(5),
          name: "submit",
          label: "Submit",
          tableId: id(2),
          kind: "create",
          access: "link",
          readOnly: false,
          fieldIds: [id(4)],
        },
        ...(includeRead
          ? [
              {
                operationId: id(6),
                name: "list",
                label: "List",
                tableId: id(2),
                kind: "read" as const,
                access: "helper" as const,
                readOnly: true,
                fieldIds: includeNameField ? [id(3), id(4), id(7)] : [id(3), id(4)],
              },
            ]
          : []),
      ],
    };
    const schemaSql = generateDatasetSchema(definition);
    const operationSource = generateDatasetOperations(definition);
    const revision = describeDatasetRevision({
      definition,
      revision: rev,
      schemaSql,
      operationSource,
    });
    h.server.datasetArtifacts.set(id(1), {
      revision,
      schemaSql,
      operationSource,
      active: true,
      cursor: {
        workspaceId: "w",
        datasetId: id(1),
        hostEpoch: "epoch",
        approvedRevisionHash: revision.revisionSha256,
        revision: 0,
        digest: "0".repeat(64),
      },
      checkpointSha256: "2".repeat(64),
    });
    h.source.set("private/dataset.json", Buffer.from(JSON.stringify(definition)));
    h.source.set(
      "app/app.publish.json",
      manifest({
        dataset: {
          kind: "dataset",
          datasetPath: "private/dataset.json",
          revision: rev,
          revisionSha256: revision.revisionSha256,
          operationIds: includeRead ? [id(5), id(6)] : [id(5)],
          createFields: [{ operationId: id(5), fieldIds: [id(4)] }],
        },
      }),
    );
    return {
      datasetId: id(1),
      submitId: id(5),
      listId: id(6),
      idFieldId: id(3),
      titleFieldId: id(4),
      nameFieldId: id(7),
    };
  }

  it("projects linkReads onto deployReview without dropping display or selectable fields, preserves them across updates, and drops stale inherited reads on schema migration", async () => {
    const h = harness();
    const ds = setupDatasetApp(h, { revision: 1, includeRead: true, includeNameField: true });
    const chosenReads = [
      { operationId: ds.listId, fieldIds: [ds.idFieldId, ds.titleFieldId, ds.nameFieldId] },
    ];

    // First deploy with linkReads returns deployReview preserving operation.display, selectable fields, and linkReads.
    const review = await h.deploy({ linkReads: chosenReads });
    if (review.kind !== "deployReview")
      throw new Error(`expected deployReview, got ${review.kind}`);
    expect(review.reason).toBe("firstPublish");
    expect(h.server.mutations()).toEqual([]);
    const reviewedCap = review.review.capabilities[0];
    expect(reviewedCap).toMatchObject({
      kind: "dataset",
      datasetId: ds.datasetId,
      linkReads: chosenReads,
    });
    if (!reviewedCap || reviewedCap.kind !== "dataset") throw new Error("expected dataset cap");
    const listOp = reviewedCap.operations.find((op) => op.operationId === ds.listId);
    expect(listOp?.display).toBeTruthy();
    expect(listOp?.fields?.map((f) => f.fieldId)).toEqual(
      expect.arrayContaining([ds.titleFieldId, ds.nameFieldId]),
    );

    // Passing linkReads on confirmation is rejected.
    await expect(
      h.call({
        action: "deploy",
        appRoot: "app",
        operationId: h.operationId,
        approvalId: review.approvalId,
        candidateDigest: review.candidateDigest,
        linkReads: chosenReads,
      }),
    ).rejects.toThrow("Choose linkReads when starting deploy");

    // Confirm publishes v1, binds dataset, and commits chosen linkReads.
    const v1 = await h.confirm(review);
    if (v1.kind !== "deployed") throw new Error(`expected deployed, got ${v1.kind}`);
    const v1Row = h.server.publications.get(v1.publicationId)!;
    expect(v1Row.candidate.capabilities[0]).toMatchObject({
      kind: "dataset",
      linkReads: chosenReads,
    });

    // Code-only update inherits live linkReads and passes requireActiveBindingsFrom on straight-through deploy.
    h.edit("document.body.textContent='v2';");
    const bodiesBeforeV2 = h.server.bodies.length;
    const v2 = await h.deploy();
    if (v2.kind !== "deployed") throw new Error(`expected deployed, got ${v2.kind}`);
    expect(v2.first).toBe(false);
    const v2Row = h.server.publications.get(v2.publicationId)!;
    expect(v2Row.candidate.capabilities[0]).toMatchObject({
      kind: "dataset",
      linkReads: chosenReads,
    });
    const v2Calls = h.server.bodies.slice(bodiesBeforeV2);
    expect(
      v2Calls.find((c) => c.method === "POST" && c.path.endsWith("/app-publications"))?.body,
    ).toMatchObject({ requireActiveBindingsFrom: v1.publicationId });
    expect(
      v2Calls.find((c) => c.method === "POST" && c.path.endsWith("/backend/activate"))?.body,
    ).toMatchObject({ requireActiveBindingsFrom: v1.publicationId });

    // Schema migration dropping the selected Name field drops stale inherited linkReads instead of throwing,
    // surfacing deployReview(capabilitiesChanged) with zero mutations.
    setupDatasetApp(h, { revision: 2, includeRead: true, includeNameField: false });
    const mutationsBeforeMigration = h.server.mutations().length;
    const migrationReview = await h.deploy();
    expect(migrationReview).toMatchObject({
      kind: "deployReview",
      reason: "capabilitiesChanged",
    });
    if (migrationReview.kind !== "deployReview") throw new Error("expected deployReview");
    expect(migrationReview.review.capabilities[0]).not.toHaveProperty("linkReads");
    expect(h.server.mutations()).toHaveLength(mutationsBeforeMigration);

    // Removing the read operation altogether also drops stale inherited linkReads cleanly.
    setupDatasetApp(h, { revision: 3, includeRead: false, includeNameField: false });
    const removedOpReview = await h.deploy();
    expect(removedOpReview).toMatchObject({
      kind: "deployReview",
      reason: "capabilitiesChanged",
    });
    expect(h.server.mutations()).toHaveLength(mutationsBeforeMigration);
  });

  it("fails closed to collectionAuthorityChanged when datasetBindings are revoked or omitted by an older relay", async () => {
    const owner = harness();
    setupDatasetApp(owner, { revision: 1, includeRead: false });
    const v1 = await owner.confirm(await owner.deploy());
    if (v1.kind !== "deployed") throw new Error("expected deployed");

    const room = harness({ room: true, server: owner.server });
    setupDatasetApp(room, { revision: 1, includeRead: false });
    room.edit("document.body.textContent='v2';");

    // Revoking the dataset binding forces owner review and blocks Room silent updates.
    owner.server.bindings.get(v1.publicationId)!.clear();
    const mutationsBefore = owner.server.mutations().length;
    await expect(room.deploy()).rejects.toThrow(
      "A Room agent can't publish this: collectionAuthorityChanged",
    );
    expect(owner.server.mutations()).toHaveLength(mutationsBefore);
    owner.edit("document.body.textContent='v2';");
    expect(await owner.deploy()).toMatchObject({
      kind: "deployReview",
      reason: "collectionAuthorityChanged",
    });
    expect(owner.server.mutations()).toHaveLength(mutationsBefore);

    // Restoring binding, then simulating an older relay that omits datasetBindings also fails closed.
    owner.server.bindings.get(v1.publicationId)!.add(id(1));
    owner.server.setOmitDatasetBindings(true);
    await expect(room.deploy()).rejects.toThrow(
      "A Room agent can't publish this: collectionAuthorityChanged",
    );
    expect(await owner.deploy()).toMatchObject({
      kind: "deployReview",
      reason: "collectionAuthorityChanged",
    });
    expect(owner.server.mutations()).toHaveLength(mutationsBefore);
  });
});

describe("rollback filter", () => {
  it("requires an active live version and refuses without one", async () => {
    const h = harness();
    await expect(h.call({ action: "rollback", appRoot: "app" })).rejects.toThrow("no live version");
  });
});

describe("Room agents", () => {
  it("update and roll back what the owner shares, and stop before anything that needs review", async () => {
    const owner = harness();
    await owner.publishFirst();
    const unshared = harness({ room: true });
    await expect(unshared.deploy()).rejects.toThrow("A Room agent can only update");
    expect(unshared.verify).not.toHaveBeenCalled();
    expect(unshared.server.calls.every((call) => call.startsWith("GET"))).toBe(true);
    // The Room works on the owner's live app.
    const room = harness({ room: true, server: owner.server });
    room.edit("document.body.textContent='v2';");
    const updated = await room.deploy();
    expect(updated).toMatchObject({ kind: "deployed", first: false });
    expect(updated).not.toHaveProperty("appUrl");
    // Rollback can't prove the stored bundle is free of likely secrets, so a Room agent refuses.
    await expect(room.call({ action: "rollback", appRoot: "app" })).rejects.toThrow(
      "A Room agent can't publish this: likelySecrets",
    );
    room.source.set("app/app.publish.json", manifest({ collection }));
    room.source.set(
      "app/responses/collection.yaml",
      Buffer.from("fields:\n  name:\n    type: text\n"),
    );
    const before = room.server.mutations().length;
    await expect(room.deploy()).rejects.toThrow(
      "A Room agent can't publish this: capabilitiesChanged",
    );
    await expect(
      room.deploy({ approvalId: randomUUID(), candidateDigest: "a".repeat(64) }),
    ).rejects.toThrow("A Room agent can only update");
    expect(room.server.mutations()).toHaveLength(before);
  });
});
