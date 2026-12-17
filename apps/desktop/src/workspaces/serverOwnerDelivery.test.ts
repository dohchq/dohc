import { afterEach, expect, it, vi } from "vitest";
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
afterEach(() => vi.useRealTimers());

it("discovers only ready documents, including after restart, and drops revoked targets", () => {
  const response = {
    ok: true,
    documents: [
      ready,
      { path: "docs/b.md", status: "preparing" },
      { path: "docs/c.md", status: "paused" },
    ],
  };
  expect(readyOwnerDeliveryDocuments(response, "workspace")).toEqual([document]);
  expect(readyOwnerDeliveryDocuments(structuredClone(response), "workspace")).toEqual([document]);
  expect(
    readyOwnerDeliveryDocuments(
      { ok: true, documents: [{ ...ready, status: "unavailable" }] },
      "workspace",
    ),
  ).toEqual([]);
});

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
