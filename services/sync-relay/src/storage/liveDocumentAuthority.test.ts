import { afterEach, expect, it, vi } from "vitest";
import { binding, fixture, scope } from "../liveTickets.test-helper";
import { personalRouteFixture } from "../personalLiveDocumentRoutes.test-helper";
import type { StorageContext } from "./context";
import {
  baselineRecord,
  currentLiveDocumentBinding,
  ticketScopeIsCurrent,
} from "./liveDocumentAuthority";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

it.each(["inherited", "accessor", "non-enumerable", "symbol", "proxy", "array"])(
  "refuses a %s record without executing caller code",
  (kind) => {
    const trap = vi.fn(() => {
      throw new Error("caller code ran");
    });
    let input: unknown = { required: "value" };
    if (kind === "inherited") input = Object.create({ required: "value" });
    if (kind === "accessor")
      Object.defineProperty(input, "required", { enumerable: true, get: trap });
    if (kind === "non-enumerable") Object.defineProperty(input, "required", { enumerable: false });
    if (kind === "symbol") Object.defineProperty(input, Symbol("extra"), { value: 1 });
    if (kind === "proxy")
      input = new Proxy(input as object, {
        ownKeys: trap,
        getPrototypeOf: trap,
        getOwnPropertyDescriptor: trap,
      });
    if (kind === "array") input = Object.assign([], { required: "value" });
    expect(() => baselineRecord(input, ["required"])).toThrow(/Invalid baseline/);
    expect(trap).not.toHaveBeenCalled();
  },
);

it("keeps a live ticket current for the owner's agent at Edit", async () => {
  const f = await personalRouteFixture((close) => {
    cleanup.push(close);
  });
  expect(
    ticketScopeIsCurrent(f.storage as StorageContext, f.agent("owner-helper").ticketScope),
  ).toBe(true);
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
