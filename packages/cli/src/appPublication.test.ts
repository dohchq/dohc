import { describe, expect, it } from "vitest";
import { OwnerAppPublicationRequest, OwnerAppPublicationResult } from "./appPublication";
import { parseCliArguments } from "./args";
import { executeCli } from "./index";

const capability = {
  kind: "collection-create",
  collectionPath: "responses",
  schemaSha256: "a".repeat(64),
  allowedFields: ["destination", "name"],
  requiredFields: ["destination"],
  readFields: ["destination"],
};
const prepared = {
  kind: "prepared",
  approvalId: "00000000-0000-4000-8000-000000000001",
  candidateDigest: "b".repeat(64),
  appRoot: "app",
  versionId: "main",
  sourceRevision: "c".repeat(64),
  sourcePaths: ["app/main.js", "responses/collection.yaml"],
  likelySecrets: [],
  capabilities: [capability],
  externalNetwork: true,
};

describe("owner publication review contract", () => {
  it("carries the files that hold a likely secret token, by path and prefix only", () => {
    const found = [{ path: "app/main.js", prefix: "ghp_" }];
    expect(OwnerAppPublicationResult.parse({ ...prepared, likelySecrets: found })).toMatchObject({
      likelySecrets: found,
    });
    expect(() =>
      OwnerAppPublicationResult.parse({
        ...prepared,
        likelySecrets: [{ path: "app/main.js", prefix: "ghp_", token: "ghp_x" }],
      }),
    ).toThrow();
    const { likelySecrets: _, ...missing } = prepared;
    expect(() => OwnerAppPublicationResult.parse(missing)).toThrow();
  });

  it("requires current collection approval state and preserves damaged approvals", () => {
    const row = {
      publicationId: "d".repeat(64),
      authorityRevision: 2,
      audience: "link",
      shareId: "s",
      grantId: "g",
      active: true,
      linkCurrent: true,
      manifestUnavailable: false,
      appRoot: "app",
      sourceRevision: "c".repeat(64),
    };
    const list = (publication: unknown) => ({
      kind: "listed",
      publications: [publication],
      nextCursor: null,
    });
    expect(OwnerAppPublicationResult.safeParse(list(row)).success).toBe(false);
    for (const collectionCapability of [null, capability, "unavailable"]) {
      const value = list({ ...row, collectionCapability, datasetCapabilities: [] });
      expect(OwnerAppPublicationResult.parse(value)).toEqual(value);
    }
  });
});

it("creates only an explicitly scoped retryable link, defaulting to View", () => {
  expect(
    OwnerAppPublicationRequest.parse({
      action: "createLink",
      workspaceId: "w",
      appRoot: "app",
      operationId: "00000000-0000-4000-8000-000000000001",
    }),
  ).toMatchObject({ access: "view" });
  for (const paths of [[], [""], ["app"]]) {
    const result = OwnerAppPublicationRequest.safeParse({
      action: "createLink",
      workspaceId: "w",
      appRoot: "app",
      operationId: "00000000-0000-4000-8000-000000000001",
      paths,
    });
    expect(result.success).toBe(paths.length === 1 && paths[0] === "app");
  }
  expect(
    OwnerAppPublicationRequest.safeParse({ action: "rotateLink", workspaceId: "w" }).success,
  ).toBe(false);
  expect(
    OwnerAppPublicationRequest.safeParse({ action: "createLink", workspaceId: "w", appRoot: "app" })
      .success,
  ).toBe(false);
});

it("refuses bearer material in publication results", () => {
  const published = {
    kind: "published",
    publicationId: "a".repeat(64),
    authorityRevision: 1,
    appQuery: "?app=" + "a".repeat(64),
  };
  expect(OwnerAppPublicationResult.parse(published)).toEqual(published);
  expect(
    OwnerAppPublicationResult.safeParse({ ...published, url: "https://relay.example/s/#secret" })
      .success,
  ).toBe(false);
  expect(
    OwnerAppPublicationResult.safeParse({ ...published, urlUnavailable: { grantId: "g" } }).success,
  ).toBe(false);
});

it("preserves the operator record in owner listings and rejects caller-selected actors", () => {
  const operatorTakedown = { actor: "operator", disabledAtMs: 30, reason: "Confirmed phishing" };
  const publication = {
    publicationId: "a".repeat(64),
    authorityRevision: 2,
    audience: "link",
    shareId: "s",
    grantId: "g",
    active: false,
    linkCurrent: true,
    manifestUnavailable: true,
    collectionCapability: null,
    datasetCapabilities: [],
    operatorTakedown,
  };
  const value = { kind: "listed", publications: [publication], nextCursor: null };
  expect(OwnerAppPublicationResult.parse(value)).toEqual(value);
  expect(
    OwnerAppPublicationResult.safeParse({
      ...value,
      publications: [{ ...publication, operatorTakedown: { ...operatorTakedown, actor: "owner" } }],
    }).success,
  ).toBe(false);
  const dated = { ...value, publications: [{ ...publication, createdAtMs: 1_790_000_000_000 }] };
  expect(OwnerAppPublicationResult.parse(dated)).toEqual(dated);
  expect(
    OwnerAppPublicationResult.safeParse({
      ...value,
      publications: [{ ...publication, createdAtMs: 0 }],
    }).success,
  ).toBe(false);
});

it("keeps the canvas recipient and current approval in the app command", () => {
  const canvas = {
    reference: "A".repeat(43),
    generation: 2,
    expectedCurrentPublicationId: "f".repeat(64),
  };
  const input = { workspaceId: "home", shareId: "share", grantId: "ben", appRoot: "Tally", canvas };
  expect(parseCliArguments(["app", "prepare", JSON.stringify(input), "--json"], {})).toMatchObject({
    verb: "appPublication",
    request: { action: "prepare", ...input },
  });
  expect(
    OwnerAppPublicationRequest.safeParse({ ...input, action: "prepare", grantId: undefined })
      .success,
  ).toBe(false);
  expect(
    OwnerAppPublicationRequest.safeParse({
      ...input,
      action: "prepare",
      audience: "workspace",
      shareId: undefined,
      grantId: undefined,
    }).success,
  ).toBe(false);
  expect(
    OwnerAppPublicationRequest.safeParse({
      workspaceId: "home",
      action: "list",
      canvasGrantId: "ben",
      appRoot: "Tally",
    }).success,
  ).toBe(false);
});

describe("verifyFrontend app publication contract", () => {
  const hash = "a".repeat(64);

  it("names a Personal app only by its appRoot", () => {
    const verify = { action: "verifyFrontend", workspaceId: "w1" } as const;
    expect(
      OwnerAppPublicationRequest.safeParse({ ...verify, appRoot: "trip", personal: true }).success,
    ).toBe(true);
    const byId = OwnerAppPublicationRequest.safeParse({
      ...verify,
      publicationId: hash,
      personal: true,
    });
    expect(byId.error?.issues.map((issue) => issue.message)).toContain(
      'Specify "personal" only with the "appRoot" of a Personal app.',
    );
  });

  it("parses CLI app verifyFrontend args and exits 1 on ok:false while printing structured JSON", async () => {
    const parsed = parseCliArguments(
      [
        "app",
        "verifyFrontend",
        JSON.stringify({ workspaceId: "w1", appRoot: "apps/booking" }),
        "--json",
      ],
      {},
    );
    expect(parsed).toMatchObject({
      verb: "appPublication",
      json: true,
      request: { action: "verifyFrontend", workspaceId: "w1", appRoot: "apps/booking" },
    });

    const failedResult = OwnerAppPublicationResult.parse({
      kind: "frontendVerified",
      ok: false,
      stage: "runtime",
      target: { kind: "candidate", appRoot: "apps/booking", sourceRevision: hash },
      startupOk: false,
      stepsOk: true,
      handshake: { delivered: true, messageCount: 0 },
      brokerCalls: [],
      steps: [],
      diagnostics: [
        {
          code: "csp_violation",
          severity: "error",
          directive: "script-src-elem",
          remedy: "Move inline script to a listed module file.",
        },
      ],
      externalRequestsBlocked: 0,
    });

    const failed = await executeCli({
      argv: [
        "app",
        "verifyFrontend",
        JSON.stringify({ workspaceId: "w1", appRoot: "apps/booking" }),
        "--json",
      ],
      cwd: "/workspace",
      env: {},
      request: async () => failedResult,
    });
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr).toBe("");
    expect(JSON.parse(failed.stdout)).toMatchObject({
      kind: "frontendVerified",
      ok: false,
      stage: "runtime",
    });

    const okResult = {
      ...failedResult,
      ok: true,
      stage: "complete" as const,
      startupOk: true,
      diagnostics: [],
    };
    const passed = await executeCli({
      argv: [
        "app",
        "verifyFrontend",
        JSON.stringify({ workspaceId: "w1", appRoot: "apps/booking" }),
        "--json",
      ],
      cwd: "/workspace",
      env: {},
      request: async () => okResult,
    });
    expect(passed.exitCode).toBe(0);
    expect(JSON.parse(passed.stdout)).toMatchObject({
      kind: "frontendVerified",
      ok: true,
      stage: "complete",
    });

    const warnedResult = OwnerAppPublicationResult.parse({
      ...okResult,
      diagnostics: [
        {
          code: "input_outside_app_root",
          severity: "warning",
          path: "tournament/spectator.tsx",
          detail:
            "Path is outside the app folder; a default share link scoped to the app folder will refuse it.",
          remedy:
            "Move shared files inside the app folder, or create a share link whose paths include every referenced folder.",
        },
      ],
    });
    const warned = await executeCli({
      argv: [
        "app",
        "verifyFrontend",
        JSON.stringify({ workspaceId: "w1", appRoot: "tournament/spectator" }),
        "--json",
      ],
      cwd: "/workspace",
      env: {},
      request: async () => warnedResult,
    });
    expect(warned.exitCode).toBe(0);
    expect(JSON.parse(warned.stdout)).toMatchObject({
      kind: "frontendVerified",
      ok: true,
      diagnostics: [{ code: "input_outside_app_root", severity: "warning" }],
    });
  });
});
