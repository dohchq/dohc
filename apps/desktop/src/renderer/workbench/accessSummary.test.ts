import type { AccessAnswer, AccessShareRow } from "@dohc/workspace-contracts/access";
import { describe, expect, it } from "vitest";
import { summarizePageAccess } from "./accessSummary";

function answer(overrides: Partial<AccessAnswer> = {}): AccessAnswer {
  return {
    ref: { kind: "path", path: "docs/plan.md", versionId: null },
    rows: [],
    visibility: "visible",
    unknownReason: null,
    coverage: { kind: "granted", complete: true, observation: "interval" },
    checkedAtMs: 1,
    freshness: "fresh",
    nextCursor: null,
    ...overrides,
  };
}

function share(overrides: Partial<AccessShareRow> = {}): AccessShareRow {
  return {
    kind: "share",
    shareId: "share-1",
    grantId: "grant-1",
    via: "named",
    granterUserId: "owner",
    granterEmail: "owner@example.com",
    recipientUserId: "sam",
    recipientEmail: "sam@example.com",
    subjectName: null,
    sharerName: null,
    selector: { paths: ["docs"], versionId: null },
    access: "edit",
    status: "active",
    generation: 1,
    ...overrides,
  };
}

const ONLINE = { online: true, signedIn: true };
const label = (a: AccessAnswer, opts: Parameters<typeof summarizePageAccess>[1] = ONLINE) =>
  summarizePageAccess(a, opts).label;

describe("summarizePageAccess for the owner", () => {
  it("says Only you only for a fresh, complete, single-page listing seen online", () => {
    expect(label(answer())).toBe("Only you");
    expect(label(answer(), { online: false, signedIn: true })).toBe("Access unknown");
    expect(label(answer(), { online: true, signedIn: false })).toBe("Access unknown");
    expect(label(answer({ nextCursor: "next" }))).toBe("Access unknown");
    expect(
      label(answer({ coverage: { kind: "granted", complete: false, observation: "interval" } })),
    ).toBe("Access unknown");
    expect(
      label(
        answer({
          unknownReason: "not-listed-yet",
          coverage: { kind: "unavailable", complete: false, observation: "interval" },
          freshness: "unknown",
        }),
      ),
    ).toBe("Access unknown");
    expect(summarizePageAccess(answer({ freshness: "stale" }), ONLINE)).toEqual({
      label: "May be out of date",
      tone: "warn",
    });
  });

  it("counts only active people and links", () => {
    const rows = [
      share(),
      share({ grantId: "g2", recipientEmail: "kai@example.com" }),
      share({ grantId: "g3", status: "revoked" }),
      share({ grantId: "g4", via: "link", recipientEmail: null, access: "view" }),
    ];
    expect(label(answer({ rows }))).toBe("2 people, 1 link");
    expect(label(answer({ rows: [rows[0]!] }))).toBe("1 person");
    expect(label(answer({ rows: [rows[3]!] }))).toBe("Anyone with the link can view");
    expect(label(answer({ rows: [rows[2]!] }))).toBe("No one else");
    expect(label(answer({ rows, nextCursor: "next" }))).toBe("3+ have access");
  });
});

describe("summarizePageAccess for a received share", () => {
  const received = (row: Partial<AccessShareRow>) =>
    answer({
      coverage: { kind: "received-own-grant", complete: true, observation: "interval" },
      rows: [share({ via: "received", ...row })],
    });

  it("names the level of the recipient's own active grant", () => {
    expect(label(received({ access: "read-write" }))).toBe("You can edit");
    expect(label(received({ access: "comment" }))).toBe("You can comment");
    expect(label(received({ access: "read-only" }), { ...ONLINE, receivedShare: true })).toBe(
      "You can view",
    );
  });

  it("says when that grant ended, even when main marks ended answers stale", () => {
    expect(label(received({ status: "revoked" }))).toBe("Access ended");
    expect(label({ ...received({ status: "revoked" }), freshness: "stale" })).toBe("Access ended");
    expect(label({ ...received({ access: "edit" }), freshness: "stale" })).toBe(
      "May be out of date",
    );
    expect(label(received({ status: "damaged" }))).toBe("Access unknown");
    expect(
      label(
        answer({
          coverage: { kind: "received-own-grant", complete: true, observation: "interval" },
        }),
      ),
    ).toBe("Access unknown");
  });
});
