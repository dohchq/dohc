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

  it("retains independent dataset binding metadata in preparation and local listings", () => {
    const datasetCapability = {
      kind: "dataset",
      name: "Orders",
      datasetId: "00000000-0000-4000-8000-000000000001",
      revision: 1,
      revisionSha256: "a".repeat(64),
      operationIds: ["00000000-0000-4000-8000-000000000002"],
      operations: [
        {
          operationId: "00000000-0000-4000-8000-000000000002",
          name: "submit",
          access: "link",
          readOnly: false,
        },
      ],
    };
    expect(
      OwnerAppPublicationResult.parse({ ...prepared, capabilities: [datasetCapability] }),
    ).toMatchObject({ capabilities: [datasetCapability] });
    const publication = {
      publicationId: "b".repeat(64),
      authorityRevision: 1,
      appRoot: "app",
      sourceRevision: "c".repeat(64),
      active: true,
      datasetCapability,
    };
    const local = { ...publication, approved: true, versionId: "main" };
    expect(OwnerAppPublicationResult.parse({ kind: "localListed", publications: [local] })).toEqual(
      { kind: "localListed", publications: [local] },
    );
    const { datasetCapability: _, ...sharedBase } = publication;
    const shared = {
      ...sharedBase,
      audience: "link",
      datasetCapabilities: [datasetCapability],
      shareId: "share",
      grantId: "grant",
      linkCurrent: true,
      manifestUnavailable: false,
      collectionCapability: null,
    };
    expect(
      OwnerAppPublicationResult.parse({ kind: "listed", publications: [shared], nextCursor: null }),
    ).toEqual({ kind: "listed", publications: [shared], nextCursor: null });
    expect(OwnerAppPublicationResult.parse({ kind: "listUnavailable" })).toEqual({
      kind: "listUnavailable",
    });
    expect(
      OwnerAppPublicationResult.safeParse({ kind: "listUnavailable", publications: [] }).success,
    ).toBe(false);
    expect(
      OwnerAppPublicationResult.safeParse({
        ...prepared,
        capabilities: [{ ...datasetCapability, source: "replace rules" }],
      }).success,
    ).toBe(false);
  });
  it("supports local preparation and approved bundle launch without share identities", () => {
    expect(
      parseCliArguments(
        ["app", "prepareLocal", JSON.stringify({ workspaceId: "w", appRoot: "app" })],
        {},
      ),
    ).toMatchObject({
      verb: "appPublication",
      request: { action: "prepareLocal", workspaceId: "w", appRoot: "app" },
    });
    expect(
      parseCliArguments(
        ["app", "launchLocal", JSON.stringify({ workspaceId: "w", publicationId: "a".repeat(64) })],
        {},
      ),
    ).toMatchObject({
      verb: "appPublication",
      request: { action: "launchLocal", workspaceId: "w", publicationId: "a".repeat(64) },
    });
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
  it("reads a publication list from a newer server that adds fields, and drops them", () => {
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
      collectionCapability: null,
      datasetCapabilities: [],
      approvalProvenance: {
        agent: { kind: "agent", label: "Helper", labelSource: "agent-declared" },
        selector: null,
        access: "view",
        committedCandidateDigest: "e".repeat(64),
        sourceRevision: "c".repeat(64),
        capabilities: [],
      },
    };
    const listed = { kind: "listed", publications: [row], nextCursor: null };
    expect(
      OwnerAppPublicationResult.parse({
        ...listed,
        addedLater: 1,
        publications: [
          {
            ...row,
            addedLater: 1,
            approvalProvenance: {
              ...row.approvalProvenance,
              agent: { ...row.approvalProvenance.agent, addedLater: 1 },
            },
          },
        ],
      }),
    ).toEqual(listed);
  });
  it("preserves every approved collection field for CLI readers", () => {
    expect(OwnerAppPublicationResult.parse(prepared)).toEqual(prepared);
  });
  it("answers an app's review state with the source or why it could not be read, and nothing else", () => {
    const request = {
      action: "checkLocal",
      workspaceId: "w",
      appRoot: "app",
      sourceIfApproved: true,
    };
    expect(OwnerAppPublicationRequest.parse(request)).toEqual(request);
    const unread = {
      kind: "localChecked",
      appRoot: "app",
      review: "unapproved",
      approval: null,
      ended: [],
      sourceError: "dohc could not read this app's source.",
    };
    expect(OwnerAppPublicationResult.parse(unread)).toEqual(unread);
    expect(
      OwnerAppPublicationResult.safeParse({ ...unread, sourceRevision: "a".repeat(64) }).success,
    ).toBe(false);
  });
  it("takes an optional version for local app reads and preparation", () => {
    for (const action of ["listLocal", "checkLocal", "prepareLocal"] as const) {
      const request = { action, workspaceId: "w", appRoot: "app" };
      expect(OwnerAppPublicationRequest.parse({ ...request, versionId: "feature" })).toEqual({
        ...request,
        versionId: "feature",
      });
      expect(OwnerAppPublicationRequest.parse(request)).toEqual(request);
      expect(OwnerAppPublicationRequest.safeParse({ ...request, versionId: "" }).success).toBe(
        false,
      );
    }
    expect(
      OwnerAppPublicationRequest.parse({
        action: "verifyFrontend",
        workspaceId: "w",
        appRoot: "app",
        versionId: "feature",
      }),
    ).toMatchObject({ versionId: "feature" });
  });

  it("lists local Collection apps with unconfirmed responses and keeps an unconfirmed withdrawal distinct", () => {
    const local = {
      publicationId: "b".repeat(64),
      authorityRevision: 3,
      appRoot: "app",
      sourceRevision: "c".repeat(64),
      approved: false,
      active: false,
      versionId: "feature",
      collectionCapability: capability,
      pendingCreates: 2,
    };
    expect(OwnerAppPublicationResult.parse({ kind: "localListed", publications: [local] })).toEqual(
      { kind: "localListed", publications: [local] },
    );
    expect(
      OwnerAppPublicationResult.safeParse({
        kind: "localListed",
        publications: [{ ...local, datasetCapability: null }],
      }).success,
    ).toBe(false);
    const { pendingCreates: _, ...withoutPending } = local;
    expect(
      OwnerAppPublicationResult.safeParse({ kind: "localListed", publications: [withoutPending] })
        .success,
    ).toBe(false);
    const { collectionCapability: _capability, pendingCreates: _pending, ...unconnected } = local;
    expect(
      OwnerAppPublicationResult.parse({ kind: "localListed", publications: [unconnected] }),
    ).toEqual({ kind: "localListed", publications: [unconnected] });
    expect(
      OwnerAppPublicationResult.safeParse({
        kind: "localListed",
        publications: [{ ...unconnected, pendingCreates: 0 }],
      }).success,
    ).toBe(false);
    const unconfirmed = {
      kind: "withdrawalUnconfirmed",
      publicationId: "b".repeat(64),
      authorityRevision: 3,
      unresolvedCreates: 2,
    };
    expect(OwnerAppPublicationResult.parse(unconfirmed)).toEqual(unconfirmed);
    expect(
      OwnerAppPublicationResult.safeParse({ ...unconfirmed, unresolvedCreates: 0 }).success,
    ).toBe(false);
  });
  it.each([
    { ...capability, schemaSha256: "caller supplied" },
    { ...capability, requiredFields: ["unknown"] },
    { ...capability, allowedFields: ["created_by"] },
  ])("refuses malformed collection capabilities", (invalid) => {
    expect(
      OwnerAppPublicationResult.safeParse({ ...prepared, capabilities: [invalid] }).success,
    ).toBe(false);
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

describe("verifyFrontend app publication contract", () => {
  const hash = "a".repeat(64);
  it("enforces XOR between appRoot and publicationId and validates expectations and steps", () => {
    expect(
      OwnerAppPublicationRequest.safeParse({
        action: "verifyFrontend",
        workspaceId: "w1",
        appRoot: "apps/booking",
        expectStartupBackend: [{ op: "backend.invoke", operation: "listItems", status: 200 }],
        steps: [
          { kind: "fill", selector: "#seats", value: "2" },
          {
            kind: "click",
            selector: "#submit",
            expectBackend: {
              op: "backend.invoke",
              operation: "bookSeat",
              status: 409,
              refusalCode: "workshop_full",
            },
          },
          { kind: "waitFor", selector: "#status", textIncludes: "Full" },
        ],
        timeoutMs: 5000,
        seed: [
          { kind: "invoke", operation: "bookSeat", input: null },
          { kind: "invoke", operation: "bookSeat", input: "Ada" },
          { kind: "record", fields: { Name: "Ada" } },
        ],
        exampleData: true,
      }).success,
    ).toBe(true);
    // Deep nesting is refused as invalid input instead of overflowing the stack.
    let deep: unknown = 1;
    for (let level = 0; level < 10_000; level++) deep = [deep];
    expect(
      OwnerAppPublicationRequest.safeParse({
        action: "verifyFrontend",
        workspaceId: "w1",
        appRoot: "apps/booking",
        seed: [{ kind: "invoke", operation: "bookSeat", input: deep }],
      }).success,
    ).toBe(false);
    expect(
      OwnerAppPublicationRequest.safeParse({
        action: "verifyFrontend",
        workspaceId: "w1",
        publicationId: hash,
      }).success,
    ).toBe(true);
    expect(
      OwnerAppPublicationRequest.safeParse({
        action: "verifyFrontend",
        workspaceId: "w1",
      }).success,
    ).toBe(false);
    expect(
      OwnerAppPublicationRequest.safeParse({
        action: "verifyFrontend",
        workspaceId: "w1",
        appRoot: "apps/booking",
        publicationId: hash,
      }).success,
    ).toBe(false);
    expect(
      OwnerAppPublicationRequest.safeParse({
        action: "verifyFrontend",
        workspaceId: "w1",
        appRoot: "apps/booking",
        expectStartupBackend: [{}],
      }).success,
    ).toBe(false);
    expect(
      OwnerAppPublicationRequest.safeParse({
        action: "verifyFrontend",
        workspaceId: "w1",
        appRoot: "apps/booking",
        timeoutMs: 500,
      }).success,
    ).toBe(false);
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
