import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  APP_PUBLICATION_MAX_REQUEST_BYTES,
  parseAppPublicationCandidate,
  type AppPublicationCandidate,
} from "@dohc/security-contract/app-publication";
import { type AppDatasetCapability, type DatasetDefinition } from "@dohc/security-contract/dataset";
import { describeDatasetRevision } from "@dohc/security-contract/dataset-artifacts";
import { generateDatasetOperations } from "@dohc/security-contract/dataset-operations";
import { sourceCaptureAdapter } from "../testing/sourceCaptureAdapter";
import { waitingApps } from "../testing/waitingApps";
import * as remoteDataset from "../workspaces/remoteDataset";
import { generateDatasetSchema } from "../workspaces/datasetGenerator";
import { APP_PUBLICATION_LIMITS } from "../workspaces/ownerAppPublication";
import { keptRule, type KeptRules } from "../workspaces/appApproval";
import { compileClosedApp } from "../workspaces/closedAppCompiler";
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
      // As on the server, the same build on the same link is the same publication.
      const publicationId = hash(JSON.stringify([body.shareId, body.grantId, candidate]));
      const existing = publications.get(publicationId);
      if (existing) return { ...existing, owner: owner(existing) };
      clock++;
      const pending = datasetIds.length > 0 && body.requireActiveBindingsFrom !== undefined;
      const row: Publication = {
        publicationId,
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
        if (
          body.requireActiveBindingsFrom === id ||
          datasetIds.some((datasetId) => !prior?.has(datasetId))
        )
          throw conflict(
            "Collection access changed while deploying. Review and approve the app again.",
          );
      }
      bindings.set(id, new Set(datasetIds));
      activate(row);
      return { publicationId: id, authorityRevision: row.authorityRevision, datasetIds };
    }
    if (action === "collection-approval") {
      if (body.requireActiveBindingsFrom)
        expect(publications.get(body.requireActiveBindingsFrom)?.collectionCapability).toBeTruthy();
      row.collectionCapability = body.capability;
      return {
        publicationId: id,
        authorityRevision: ++row.authorityRevision,
        capability: body.capability,
      };
    }
    if (action === "withdraw") {
      row.active = false;
      return { ...row, authorityRevision: ++row.authorityRevision, owner: owner(row) };
    }
    if (action === "reactivate") {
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
  const keptRules = vi.fn(
    async (
      _workspace: unknown,
      _held: AppPublicationCandidate,
      _next: AppPublicationCandidate,
    ): Promise<KeptRules> => ({ kept: new Set(), unread: [] }),
  );
  const { waiting, waits } = waitingApps();
  const create = (fromWindow?: true) =>
    createOwnerAppPublicationHandler({
      waits,
      callerKey: localOwnerCliCaller,
      ...(fromWindow ? { fromWindow } : { keptRules }),
      inRoom: () => options.room === true,
      withWorkspaceOperation: (_caller: string, _workspaceId, work) =>
        work({ workspace, signal: controller.signal, scope: "cli", assertCurrent() {} }),
      remoteForWorkspace: async () => ({
        credentials: {
          serverUrl: "https://account.example",
          relayUrl: "https://relay.example",
          userId: "owner",
          token: "test-only",
          email: "owner@example.test",
        },
        credentialGeneration: 1,
      }),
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
  const handler = create(options.fromWindow);
  const call = async (input: object) =>
    OwnerAppPublicationResult.parse(await handler("w", { workspaceId: "w", ...input }));
  const windowHandler = create(true);
  const click = async (input: object) =>
    OwnerAppPublicationResult.parse(await windowHandler("w", { workspaceId: "w", ...input }));
  /** A person shares the app's current source in dohc's window, on its one link. */
  const share = async (linkReads?: object) => {
    const [link] = server.links;
    const made =
      link ?? (await click({ action: "createLink", appRoot: "app", operationId: randomUUID() }));
    const { shareId, grantId } = made as { shareId: string; grantId: string };
    const prepared = await click({ action: "prepare", appRoot: "app", shareId, grantId });
    if (prepared.kind !== "prepared") throw new Error("not prepared");
    const { approvalId, candidateDigest } = prepared;
    const published = await click({
      action: "approve",
      approvalId,
      candidateDigest,
      ...(linkReads ? { linkReads } : {}),
    });
    if (published.kind !== "published") throw new Error("not published");
    return published;
  };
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
  return {
    source,
    server,
    verify,
    keptRules,
    call,
    click,
    waiting,
    deploy,
    confirm,
    share,
    publishFirst,
    edit,
    operationId,
  };
}

describe("deploy", () => {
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

  it("refuses an app its link's fields push over the size limit, before making the link", async () => {
    const small = harness();
    await small.publishFirst();
    const published = small.server.bodies.find(
      ({ method, path }) => method === "POST" && path.endsWith("/app-publications"),
    );
    // The server gives a new link two UUIDs.
    const body = { ...(published!.body as object), shareId: randomUUID(), grantId: randomUUID() };
    const padding = APP_PUBLICATION_MAX_REQUEST_BYTES + 1 - Buffer.byteLength(JSON.stringify(body));
    const h = harness({
      compile: async (...input) => {
        const built = await compileClosedApp(...input);
        built.compiler.version += "x".repeat(padding);
        return built;
      },
    });
    await expect(h.deploy()).rejects.toThrow("supported publication size");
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

  const useCollection = (h: ReturnType<typeof harness>) => {
    h.source.set("app/app.publish.json", manifest({ collection }));
    h.source.set(
      "app/responses/collection.yaml",
      Buffer.from("fields:\n  name:\n    type: text\n"),
    );
  };
  const ONLY_A_PERSON =
    "Only a person can publish it, in dohc: open the app’s widget menu and choose Publish app.";
  /** The other door: a link, then prepare and approve. */
  const approveDirectly = async (h: ReturnType<typeof harness>) => {
    const { shareId, grantId } = h.server.links[0]!;
    const prepared = await h.call({ action: "prepare", appRoot: "app", shareId, grantId });
    if (prepared.kind !== "prepared") throw new Error("not prepared");
    const { approvalId, candidateDigest } = prepared;
    return h.call({ action: "approve", approvalId, candidateDigest });
  };

  it("leaves the first version of an app that uses data to a person, and makes no link for it", async () => {
    const h = harness();
    useCollection(h);
    await expect(h.deploy()).rejects.toThrow(
      `This app asks to use more of app/responses, and no one has shared that yet. ${ONLY_A_PERSON}`,
    );
    expect(h.server.mutations()).toEqual([]);
    await h.call({ action: "createLink", appRoot: "app", operationId: randomUUID() });
    const before = h.server.mutations().length;
    await expect(approveDirectly(h)).rejects.toThrow(ONLY_A_PERSON);
    expect(h.server.mutations()).toHaveLength(before);
  });

  it("leaves wider access to a person, and updates within it once they gave it", async () => {
    const h = harness();
    const first = await h.publishFirst();
    useCollection(h);
    const before = h.server.mutations().length;
    const refusal = `This app asks to use more of app/responses, which the version people have now can't. ${ONLY_A_PERSON}`;
    await expect(h.deploy()).rejects.toThrow(refusal);
    await expect(approveDirectly(h)).rejects.toThrow(refusal);
    expect(h.server.mutations()).toHaveLength(before);
    expect(h.server.publications.get(first.publicationId)!.active).toBe(true);

    const shared = await h.share();
    h.edit("document.body.textContent='v2';");
    expect(await h.deploy()).toMatchObject({
      kind: "deployed",
      previousPublicationId: shared.publicationId,
    });
    h.edit("document.body.textContent='v3';");
    expect(await approveDirectly(h)).toMatchObject({ kind: "published" });
    expect(
      h.server.bodies.findLast(({ path }) => path.endsWith("/collection-approval"))?.body,
    ).toHaveProperty("requireActiveBindingsFrom");
  });

  const says = "It asks to use more of app/responses.";
  const listed = { action: "list", appRoot: "app" };

  it("waits for a person once an agent can't publish, until they publish it here", async () => {
    const h = harness();
    useCollection(h);
    await expect(h.deploy()).rejects.toThrow(ONLY_A_PERSON);
    const first = {
      says,
      at: {
        account: "https://account.example#https://relay.example#owner",
        grantId: null,
        live: null,
        reference: undefined,
      },
    };
    expect(h.waiting.get("app")).toEqual(first);
    // Opening Publish app settles nothing by itself.
    await h.click(listed);
    expect(h.waiting.get("app")).toEqual(first);
    const { publicationId } = await h.share();
    expect(h.waiting.size).toBe(0);

    h.source.set(
      "app/app.publish.json",
      manifest({ collection: { ...collection, allowedFields: ["name", "note"] } }),
    );
    h.source.set(
      "app/responses/collection.yaml",
      Buffer.from("fields:\n  name:\n    type: text\n  note:\n    type: text\n"),
    );
    await expect(h.deploy()).rejects.toThrow(ONLY_A_PERSON);
    expect(h.waiting.get("app")?.at).toMatchObject({ grantId: "g1", live: publicationId });
    // The agent takes back what it asked for, so nothing waits.
    useCollection(h);
    expect(await h.deploy()).toMatchObject({ unchanged: true });
    expect(h.waiting.size).toBe(0);
  });

  it("stops waiting once Publish app's list shows a version from elsewhere, or none", async () => {
    const h = harness();
    const first = await h.publishFirst();
    useCollection(h);
    const ask = async () => {
      await expect(h.deploy()).rejects.toThrow(ONLY_A_PERSON);
      await h.click(listed);
      await h.click({ action: "list", appRoot: "other" });
      expect(h.waiting.size).toBe(1);
    };
    await ask();
    const live = h.server.publications.get(first.publicationId)!;
    const elsewhere = { ...live, publicationId: "e".repeat(64), createdAtMs: 99 };
    // Another link's version says nothing about this one.
    h.server.publications.set(elsewhere.publicationId, { ...elsewhere, grantId: "g2" });
    await h.click(listed);
    expect(h.waiting.size).toBe(1);
    live.active = false;
    h.server.publications.set(elsewhere.publicationId, elsewhere);
    await h.click(listed);
    expect(h.waiting.size).toBe(0);

    await ask();
    elsewhere.active = false;
    await h.click(listed);
    expect(h.waiting.size).toBe(0);
  });

  it("stops waiting once the person unpublishes the app, and says so when an agent asks again", async () => {
    const h = harness();
    const { publicationId, authorityRevision } = await h.publishFirst();
    useCollection(h);
    await expect(h.deploy()).rejects.toThrow(ONLY_A_PERSON);
    await h.click({
      action: "withdraw",
      publicationId,
      expectedAuthorityRevision: authorityRevision,
    });
    expect(h.waiting.size).toBe(0);
    await expect(approveDirectly(h)).rejects.toThrow("This app was unpublished from this link.");
    expect(h.waiting.get("app")).toEqual({
      says: "It asks to be published again and use more of app/responses.",
      at: {
        account: "https://account.example#https://relay.example#owner",
        grantId: "g1",
        live: null,
        reference: undefined,
      },
    });
    await h.share();
    expect(h.waiting.size).toBe(0);
  });

  it("keeps what an agent asked for after the list or the publication that answers started", async () => {
    const h = harness();
    const first = await h.publishFirst();
    const relay = h.server.relay.getMockImplementation()!;
    /** An agent asks for more once `path` is on its way, and the request answers with what it had read. */
    const askDuring = (matches: (path: string, method?: string) => boolean) =>
      h.server.relay.mockImplementation(async (credentials, path, init) => {
        const answer = await relay(credentials, path, init);
        if (!matches(path, init?.method)) return answer;
        h.server.relay.mockImplementation(relay);
        useCollection(h);
        await expect(h.deploy()).rejects.toThrow(ONLY_A_PERSON);
        return answer;
      });
    h.server.publications.get(first.publicationId)!.active = false;
    askDuring((path) => path.includes("app-publications?"));
    // The old answer has no version, and the agent compared with one published since.
    const stale = h.click(listed);
    h.server.publications.get(first.publicationId)!.active = true;
    await stale;
    expect(h.waiting.get("app")?.at.live).toBe(first.publicationId);

    h.source.set("app/app.publish.json", manifest());
    h.edit("document.body.textContent='v2';");
    expect(await h.deploy()).toMatchObject({ kind: "deployed" });
    expect(h.waiting.size).toBe(0);
    h.edit("document.body.textContent='v3';");
    askDuring((path, method) => method === "POST" && path.endsWith("/app-publications"));
    await h.share();
    expect(h.waiting.size).toBe(1);
  });

  it("stops waiting once the app is gone", async () => {
    const h = harness();
    useCollection(h);
    await expect(h.deploy()).rejects.toThrow(ONLY_A_PERSON);
    h.source.clear();
    await h.click(listed);
    expect(h.waiting.size).toBe(0);
  });

  it("keeps no request that doesn't wait for a person, or comes from a Room", async () => {
    const h = harness();
    await h.publishFirst();
    useCollection(h);
    h.keptRules.mockResolvedValue({ kept: new Set(), unread: ["Guests"] });
    await expect(h.deploy()).rejects.toThrow("Try again.");
    h.verify.mockResolvedValueOnce({ ...verified, ok: false });
    await expect(h.deploy()).rejects.toThrow("failed verifyFrontend");
    expect(h.waiting.size).toBe(0);
    const room = harness({ room: true, server: h.server });
    useCollection(room);
    await expect(room.deploy()).rejects.toThrow(ONLY_A_PERSON);
    expect(room.waiting.size).toBe(0);
  });

  it("doesn't bring back Collection access its owner ended, though the app is unchanged", async () => {
    const h = harness();
    useCollection(h);
    const first = await h.share();
    h.server.publications.get(first.publicationId)!.collectionCapability = null;
    const before = h.server.mutations().length;
    await expect(h.deploy()).rejects.toThrow(ONLY_A_PERSON);
    h.edit("document.body.textContent='v2';");
    await expect(h.deploy()).rejects.toThrow(ONLY_A_PERSON);
    await expect(approveDirectly(h)).rejects.toThrow(ONLY_A_PERSON);
    expect(h.server.mutations()).toHaveLength(before);
  });

  it("compares with the Collection access its owner narrowed", async () => {
    const h = harness();
    const using = (fields: string[]) => {
      const narrowed = { ...collection, allowedFields: fields, readFields: fields };
      h.source.set("app/app.publish.json", manifest({ collection: narrowed }));
      return { ...narrowed, collectionPath: "app/responses" };
    };
    h.source.set(
      "app/responses/collection.yaml",
      Buffer.from("fields:\n  name:\n    type: text\n  note:\n    type: text\n"),
    );
    using(["name", "note"]);
    const first = await h.share();
    const row = h.server.publications.get(first.publicationId)!;
    const live = row.collectionCapability as object;
    row.collectionCapability = { ...live, allowedFields: ["name"], readFields: ["name"] };
    h.edit("document.body.textContent='v2';");
    await expect(h.deploy()).rejects.toThrow("asks to use more of app/responses");
    using(["name"]);
    const less = await h.deploy();
    expect(less).toMatchObject({ kind: "deployReview", reason: "capabilitiesChanged" });
    expect(await h.confirm(less)).toMatchObject({ kind: "deployed" });
  });

  it("leaves an app someone unpublished to a person, even one that uses no data", async () => {
    const h = harness();
    const first = await h.publishFirst();
    h.server.publications.get(first.publicationId)!.active = false;
    const before = h.server.mutations().length;
    const refusal = `This app was unpublished from this link. ${ONLY_A_PERSON}`;
    const { shareId, grantId } = h.server.links[0]!;
    await expect(h.deploy({ shareId, grantId })).rejects.toThrow(refusal);
    await expect(approveDirectly(h)).rejects.toThrow(refusal);
    const stored = await h.call({
      action: "reviewReactivation",
      publicationId: first.publicationId,
    });
    if (stored.kind !== "prepared") throw new Error("not prepared");
    const { approvalId, candidateDigest } = stored;
    await expect(h.call({ action: "approve", approvalId, candidateDigest })).rejects.toThrow(
      refusal,
    );
    expect(h.server.mutations()).toHaveLength(before);
    await h.share();
    h.edit("document.body.textContent='v2';");
    expect(await h.deploy()).toMatchObject({ kind: "deployed" });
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
    await expect(h.deploy()).rejects.toThrow("Publish it in the dohc window");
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
    h.edit(`export const key = 'ghp_${"a".repeat(36)}';`);
    const review = await h.deploy({ expectedCurrentPublicationId: first.publicationId });
    expect(review).toMatchObject({ kind: "deployReview", reason: "likelySecrets" });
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
});

describe("rollback to an earlier version", () => {
  it("leaves one that uses more than the live version to a person", async () => {
    const h = harness();
    h.source.set("app/app.publish.json", manifest({ collection }));
    h.source.set(
      "app/responses/collection.yaml",
      Buffer.from("fields:\n  name:\n    type: text\n"),
    );
    await h.share();
    h.source.set("app/app.publish.json", manifest());
    // Using less needs no person, only the usual look.
    const less = await h.deploy();
    expect(less).toMatchObject({ kind: "deployReview", reason: "capabilitiesChanged" });
    expect(await h.confirm(less)).toMatchObject({ kind: "deployed" });
    const before = h.server.mutations().length;
    await expect(h.call({ action: "rollback", appRoot: "app" })).rejects.toThrow(
      "which the version people have now can't. Only a person can publish it",
    );
    expect(h.server.mutations()).toHaveLength(before);
  });
});

describe("first-publish review", () => {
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

  it("does not discard inherited reads when the server cannot check the rules", async () => {
    const h = harness();
    const ds = setupDatasetApp(h, { includeNameField: false });
    await h.share([{ operationId: ds.listId, fieldIds: [ds.idFieldId, ds.titleFieldId] }]);
    h.edit("document.body.textContent='v2';");
    const mutations = h.server.mutations();
    const lookup = vi
      .spyOn(remoteDataset, "resolveRemoteDatasetRevision")
      .mockRejectedValueOnce(new Error("Server temporarily unavailable"));
    try {
      await expect(h.deploy()).rejects.toThrow("Server temporarily unavailable");
      expect(h.server.mutations()).toEqual(mutations);
    } finally {
      lookup.mockRestore();
    }
  });

  it("keeps the link reads a person chose across updates, and drops stale ones on schema migration", async () => {
    const h = harness();
    const ds = setupDatasetApp(h, { revision: 1, includeRead: true, includeNameField: true });
    const chosenReads = [
      { operationId: ds.listId, fieldIds: [ds.idFieldId, ds.titleFieldId, ds.nameFieldId] },
    ];

    // An agent can't open a list to people with the link, whichever reads it asks for.
    await expect(h.deploy({ linkReads: chosenReads })).rejects.toThrow(
      "This app asks to use Responses, and no one has shared that yet.",
    );
    expect(h.server.mutations()).toEqual([]);
    const v1 = await h.share(chosenReads);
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

    const mutationsBeforeMigration = h.server.mutations().length;
    expect(await h.deploy({ linkReads: [] })).toMatchObject({
      kind: "deployReview",
      reason: "capabilitiesChanged",
    });

    // Changed list rules wait for a person, unless they give the app the same reach.
    setupDatasetApp(h, { revision: 2, includeRead: true, includeNameField: false });
    await expect(h.deploy()).rejects.toThrow("asks to use the changed rules of Responses");
    h.keptRules.mockResolvedValueOnce({ kept: new Set(), unread: ["Responses"] });
    await expect(h.deploy()).rejects.toThrow(
      "dohc couldn't read the rules of Responses, so it can't tell whether this app asks for more than it has. Try again. Only a person can publish it",
    );
    h.keptRules.mockImplementation(async (_workspace, held, next) => ({
      kept: new Set([
        keptRule(
          held.capabilities[0] as AppDatasetCapability,
          next.capabilities[0] as AppDatasetCapability,
        ),
      ]),
      unread: [],
    }));
    // The migration dropped the selected Name field, so the stale inherited linkReads go instead of throwing,
    // surfacing deployReview(capabilitiesChanged) with zero mutations.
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

  it("doesn't let an agent show a list's records to people with the link", async () => {
    const h = harness();
    const ds = setupDatasetApp(h);
    await h.share();
    const linkReads = [
      { operationId: ds.listId, fieldIds: [ds.idFieldId, ds.titleFieldId, ds.nameFieldId] },
    ];
    const refusal = 'asks to show "list" in Responses to anyone with its link, which the version';
    const before = h.server.mutations().length;
    await expect(h.deploy({ linkReads })).rejects.toThrow(refusal);
    const { shareId, grantId } = h.server.links[0]!;
    const prepared = await h.call({ action: "prepare", appRoot: "app", shareId, grantId });
    if (prepared.kind !== "prepared") throw new Error("not prepared");
    const { approvalId, candidateDigest } = prepared;
    await expect(
      h.call({ action: "approve", approvalId, candidateDigest, linkReads }),
    ).rejects.toThrow(refusal);
    expect(h.server.mutations()).toHaveLength(before);
  });

  it("holds a direct approval to what is live, and to its access, as it publishes", async () => {
    const h = harness();
    setupDatasetApp(h);
    const first = await h.share();
    const { shareId, grantId } = h.server.links[0]!;
    const prepare = async (text: string) => {
      h.edit(text);
      const prepared = await h.call({ action: "prepare", appRoot: "app", shareId, grantId });
      if (prepared.kind !== "prepared") throw new Error("not prepared");
      const { approvalId, candidateDigest } = prepared;
      return () => h.call({ action: "approve", approvalId, candidateDigest });
    };
    await (
      await prepare("document.body.textContent='v2';")
    )();
    expect(
      h.server.bodies.findLast(({ path }) => path.endsWith("/backend/activate")),
    ).toMatchObject({ body: { requireActiveBindingsFrom: first.publicationId } });
    // The same build again changes nothing, and doesn't fail.
    const published = await (await prepare("document.body.textContent='v2';"))();
    expect(published).toMatchObject({ kind: "published", access: "view" });
    if (published.kind !== "published") throw new Error("not published");
    expect(h.server.publications.get(published.publicationId)!.active).toBe(true);
    // A person shares another version between the agent's preparation and its approval.
    const approve = await prepare("document.body.textContent='v3';");
    h.edit("document.body.textContent='mine';");
    await h.share();
    const before = h.server.mutations().length;
    await expect(approve()).rejects.toThrow("Someone shared another version of this app first.");
    expect(h.server.mutations()).toHaveLength(before);
  });

  it("leaves the app to a person when datasetBindings are revoked or omitted by an older relay", async () => {
    const owner = harness();
    setupDatasetApp(owner, { revision: 1, includeRead: false });
    const v1 = await owner.share();

    const room = harness({ room: true, server: owner.server });
    setupDatasetApp(room, { revision: 1, includeRead: false });
    room.edit("document.body.textContent='v2';");

    // Revoking the dataset binding forces owner review and blocks Room silent updates.
    owner.server.bindings.get(v1.publicationId)!.clear();
    const mutationsBefore = owner.server.mutations().length;
    const refusal = "asks to use Responses, which the version people have now can't.";
    await expect(room.deploy()).rejects.toThrow(refusal);
    expect(owner.server.mutations()).toHaveLength(mutationsBefore);
    owner.edit("document.body.textContent='v2';");
    await expect(owner.deploy()).rejects.toThrow(refusal);
    expect(owner.server.mutations()).toHaveLength(mutationsBefore);

    // Restoring binding, then simulating an older relay that omits datasetBindings also fails closed.
    owner.server.bindings.get(v1.publicationId)!.add(id(1));
    owner.server.setOmitDatasetBindings(true);
    await expect(room.deploy()).rejects.toThrow(refusal);
    await expect(owner.deploy()).rejects.toThrow(refusal);
    expect(owner.server.mutations()).toHaveLength(mutationsBefore);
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
      "which the version people have now can't. Only a person can publish it",
    );
    await expect(
      room.deploy({ approvalId: randomUUID(), candidateDigest: "a".repeat(64) }),
    ).rejects.toThrow("A Room agent can only update");
    expect(room.server.mutations()).toHaveLength(before);
  });
});
