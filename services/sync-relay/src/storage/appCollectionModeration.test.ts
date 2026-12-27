import { expect, it } from "vitest";
import { fixture } from "../testing/appCollectionFixture";

const ownerPage = { workspaceId: "w", ownerUserId: "owner", grantId: "g", limit: 100 };

it("selects immutable public acceptances and keeps private identities out of the result", () => {
  const f = fixture(),
    first = f.accept(),
    second = f.accept({ idempotencyKey: "second" });
  f.storage.mintLinkSession({
    session: {
      sessionId: "session-other",
      capabilityHash: "other-session-hash",
      grantId: "g",
      generation: 1,
      mintedAtMs: 2,
      expiresAtMs: 10000,
    },
  });
  const other = f.accept({
    idempotencyKey: "other",
    capabilityHash: "other-session-hash",
    profileTokenHash: "another-profile",
  });
  const page = f.storage.readOwnerAppCollectionAcceptances(ownerPage);
  expect(page.acceptances.map((x) => x.acceptanceId).sort()).toEqual(
    [first, second, other].map((x) => x.acceptanceId).sort(),
  );
  const publicId = page.acceptances.find(
    (x) => x.acceptanceId === first.acceptanceId,
  )!.publicPrincipalId;
  expect(
    f.storage.readOwnerAppCollectionAcceptances({ ...ownerPage, publicPrincipalId: publicId })
      .acceptances,
  ).toHaveLength(2);
  expect(page.acceptances[0]).toMatchObject({ versionId: "main", collectionPath: "responses" });
  const privateIds = f.raw
    .prepare("SELECT principal_id FROM sync_relay_link_principals")
    .all()
    .map((x) => String(x.principal_id));
  for (const privateId of privateIds) expect(JSON.stringify(page)).not.toContain(privateId);
  expect(JSON.stringify(page)).not.toContain("profile-secret-hash");
  expect(JSON.stringify(page)).not.toContain("idempotencyKey");
  f.write(first.path, "---\ncreated_by: forged\nacceptance_id: forged\n---\n", first.objectId);
  expect(f.storage.readOwnerAppCollectionAcceptances(ownerPage)).toEqual(page);
  f.write(first.path, "", first.objectId, "delete");
  f.storage.revokeShareGrant({ shareId: "s", grantId: "g", revokedAtMs: 21 });
  expect(f.storage.readOwnerAppCollectionAcceptances(ownerPage)).toEqual(page);
});

it("pages without repeats and refuses another owner or workspace", () => {
  const f = fixture();
  for (let i = 0; i < 3; i++) f.accept({ idempotencyKey: `vote-${i}` });
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = f.storage.readOwnerAppCollectionAcceptances({
      ...ownerPage,
      limit: 1,
      afterAcceptanceId: cursor,
    });
    ids.push(...page.acceptances.map((x) => x.acceptanceId));
    cursor = page.nextAcceptanceId ?? undefined;
  } while (cursor);
  expect(ids).toHaveLength(3);
  expect(new Set(ids).size).toBe(3);
  expect(() =>
    f.storage.readOwnerAppCollectionAcceptances({ ...ownerPage, ownerUserId: "other" }),
  ).toThrow();
  expect(() =>
    f.storage.readOwnerAppCollectionAcceptances({ ...ownerPage, workspaceId: "other" }),
  ).toThrow();
  expect(
    f.storage.readOwnerAppCollectionAcceptances({
      ...ownerPage,
      publicPrincipalId: "foreign-public",
    }).acceptances,
  ).toEqual([]);
  for (const limit of [0, 101, 1.5])
    expect(() => f.storage.readOwnerAppCollectionAcceptances({ ...ownerPage, limit })).toThrow();
});
