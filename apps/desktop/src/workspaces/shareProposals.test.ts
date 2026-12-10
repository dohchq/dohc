import { describe, expect, it } from "vitest";
import { SharedFileReadOnlyError } from "@dohc/workspace-contracts/relay";
import type { ShareAccess } from "@dohc/security-contract/share-selector";
import {
  assertShareProposalGranter,
  requireShareViewMembership,
  requireShareViewProposalScope,
  sameShareViewProposalScope,
  shareProposalOpPath,
} from "./shareProposals";

function marker(
  overrides: {
    access?: ShareAccess | null;
    ended?: boolean;
    shareId?: string;
    recipientUserId?: string;
    paths?: string[];
  } = {},
): Record<string, unknown> {
  const access = overrides.access === undefined ? "edit" : overrides.access;
  return {
    shareId: overrides.shareId ?? "share-1",
    recipientUserId: overrides.recipientUserId ?? "recipient-1",
    granterEmail: "granter@example.com",
    relayUrl: "https://relay.example.com",
    ended: overrides.ended ?? false,
    grantedSelector:
      access === null
        ? // Damage: a selector whose level the relay could not have issued.
          { paths: overrides.paths ?? ["docs"], versionId: null, access: "owner" }
        : { paths: overrides.paths ?? ["docs"], versionId: null, access },
  };
}

// The reverse path submitting owes, and what it is allowed to depend on.
// Listing and withdrawing already-sent changes ask for MEMBERSHIP, never for
// the level: a granter can narrow a share while changes wait, and a withdraw
// a downgrade removes would strand them in front of someone who may never
// answer. The relay draws the same line on its own withdraw route.
describe("requireShareViewMembership (seeing and taking back)", () => {
  it("resolves the share at every level, including the ones that cannot send", () => {
    for (const access of ["view", "comment", "edit"] as const) {
      const scope = requireShareViewMembership(marker({ access }));
      expect(
        scope.shareId,
        `${access}: a level test here loses the reverse path to a downgrade`,
      ).toBe("share-1");
      expect(scope.grant.access).toBe(access);
    }
  });

  it("refuses a grant that reads back as damage, and a marker with no share id", () => {
    expect(
      () => requireShareViewMembership(marker({ access: null })),
      "a damaged grant must never resolve a share id",
    ).toThrow(SharedFileReadOnlyError);
    expect(() => requireShareViewMembership(marker({ shareId: "" }))).toThrow(
      SharedFileReadOnlyError,
    );
  });
});

describe("requireShareViewProposalScope (the recipient lane)", () => {
  it("treats reordered selector paths as the same effective scope", () => {
    const left = requireShareViewProposalScope(marker({ paths: ["docs", "images"] }));
    const right = requireShareViewProposalScope(marker({ paths: ["images", "docs"] }));

    expect(sameShareViewProposalScope(left, right)).toBe(true);
    expect(
      sameShareViewProposalScope(
        left,
        requireShareViewProposalScope(marker({ paths: ["docs", "other"] })),
      ),
    ).toBe(false);
  });

  it("resolves the share and its pinned grant at edit level", () => {
    const scope = requireShareViewProposalScope(marker());
    expect(scope.shareId).toBe("share-1");
    expect(scope.grant.access).toBe("edit");
    expect(scope.grant.paths).toEqual(["docs"]);
  });

  it("refuses a view-level share view", () => {
    expect(() => requireShareViewProposalScope(marker({ access: "view" }))).toThrow(
      SharedFileReadOnlyError,
    );
  });

  it("refuses an ended edit share view", () => {
    expect(() => requireShareViewProposalScope(marker({ ended: true }))).toThrow(
      SharedFileReadOnlyError,
    );
  });
});

describe("assertShareProposalGranter (the granter lane)", () => {
  it("allows a workspace this machine owns", () => {
    expect(() => assertShareProposalGranter(undefined)).not.toThrow();
  });

  it("refuses every share view, edit included", () => {
    for (const shareView of [
      marker(),
      marker({ access: "view" }),
      marker({ access: null }),
      null,
    ]) {
      expect(
        () => assertShareProposalGranter(shareView),
        "a share view accepting its own changes writes into someone else's workspace",
      ).toThrow("This is a shared view");
    }
  });
});

describe("shareProposalOpPath", () => {
  it("states the after path for a write and the base path for a delete", () => {
    expect(
      shareProposalOpPath({
        afterPath: "docs/b.md",
        basedOnPath: "docs/a.md",
        currentPath: "docs/a.md",
      }),
    ).toBe("docs/b.md");
    expect(
      shareProposalOpPath({
        afterPath: null,
        basedOnPath: "docs/a.md",
        currentPath: "docs/a.md",
      }),
    ).toBe("docs/a.md");
  });
});
