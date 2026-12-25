import { afterEach, expect, it } from "vitest";
import { binding, fixture, scope } from "../liveTickets.test-helper";
import type { StorageContext } from "./context";
import { currentLiveDocumentBinding } from "./liveDocumentAuthority";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

it("opens a file that has been a canvas layout live for its owner only", async () => {
  const f = await fixture();
  cleanup.push(() => f.close());
  const document = {
    workspaceId: scope.workspaceId,
    mainVersionId: "main",
    objectId: binding.objectId,
    lineageClaimId: binding.lineageClaimId,
  };
  const opens = () =>
    [
      { kind: "owner" as const, userId: "owner-1" },
      { kind: "named" as const, userId: scope.userId, grantId: scope.grantId },
    ].map(
      (actor) => currentLiveDocumentBinding(f.storage as StorageContext, { document, actor }).kind,
    );
  expect(opens()).toEqual(["current", "current"]);
  // An earlier revision was a layout. The current one is not.
  f.raw
    .prepare(
      "INSERT INTO sync_relay_layout_revisions (workspace_id,blob_sha256,object_id) VALUES (?,?,?)",
    )
    .run(scope.workspaceId, "a".repeat(64), binding.objectId);
  expect(opens()).toEqual(["current", "refused"]);
});
