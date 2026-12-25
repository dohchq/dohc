import { describe, expect, it } from "vitest";
import { OwnerAppPublicationRequest, OwnerAppPublicationResult } from "./appPublication";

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
