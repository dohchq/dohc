import { expect, it } from "vitest";
import { readyOwnerDeliveryDocuments } from "./serverOwnerDelivery";

const binding = {
  workspaceId: "workspace",
  mainVersionId: "main",
  objectId: "object",
  lineageClaimId: "a".repeat(64),
  currentPath: "docs/a.md",
  selectorPaths: ["docs"],
  restoreFenceGeneration: 1,
};
const document = { binding, relayDatabaseNamespace: "namespace" };
const ready = { path: "docs/a.md", status: "ready", document };

it("rejects foreign workspaces, versions, paths, duplicates and excessive target counts", () => {
  for (const row of [
    { ...ready, document: { ...document, binding: { ...binding, workspaceId: "foreign" } } },
    { ...ready, document: { ...document, binding: { ...binding, mainVersionId: "version" } } },
    { ...ready, path: "another.md" },
  ]) {
    expect(() =>
      readyOwnerDeliveryDocuments({ ok: true, documents: [row] }, "workspace"),
    ).toThrow();
  }
  expect(() =>
    readyOwnerDeliveryDocuments({ ok: true, documents: [ready, ready] }, "workspace"),
  ).toThrow();
  expect(() =>
    readyOwnerDeliveryDocuments({ ok: true, documents: Array(65).fill(ready) }, "workspace"),
  ).toThrow();
});

it("reads the same documents from a list with answers it does not know", () => {
  const list = { ok: true, documents: [ready] };
  expect(
    readyOwnerDeliveryDocuments({ ...list, hasPauses: true, hasEditShares: false }, "workspace"),
  ).toEqual(readyOwnerDeliveryDocuments(list, "workspace"));
});
