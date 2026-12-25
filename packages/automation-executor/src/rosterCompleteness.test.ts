import { expect, it } from "vitest";
import { listRosterGrants, readStoredRoster } from "./rosterListing";

const facts = {
  shareId: "share",
  generation: 2,
  status: "active",
  granterUserId: "owner",
  granterEmail: "owner@example.test",
  subjectName: "Trip",
  sharerName: "Owner",
};
const { granterUserId, granterEmail, ...linkFacts } = facts;
const selector = { paths: ["Trip"], versionId: null };
const named = {
  ...facts,
  workspaceId: "workspace",
  grantId: "named",
  principalKind: "user",
  recipientUserId: "recipient",
  recipientEmail: "recipient@example.test",
  revokedAtMs: null,
  selector,
  access: "edit",
  automationsGeneration: null,
};
const link = (access: string, dependents: unknown[] = []) => ({
  ...linkFacts,
  grantId: `link-${access}`,
  selector,
  access,
  automationsGeneration: null,
  dependents,
});
const acquire = (links: unknown[], granted: unknown[] = []) =>
  listRosterGrants("workspace", async (path) => ({
    status: 200,
    body: path.startsWith("/sync/shares?") ? { granterUserId, granterEmail, granted } : { links },
  }));

it("allowlists live and stored facts, including nested links and dependents", async () => {
  const secrets = {
    credentials: { token: "secret" },
    bearerUrl: "https://secret.test/bearer",
    browserInvitationUrl: "https://secret.test/invite",
    shareCode: "secret-code",
    token: "secret-token",
  };
  const answer = await acquire(
    [
      {
        ...link("edit", [
          {
            grantId: "dependent",
            recipientUserId: "recipient",
            recipientEmail: "recipient@example.test",
            generation: 1,
            access: "edit",
            ...secrets,
          },
        ]),
        ...secrets,
      },
    ],
    [{ ...named, ...secrets }],
  );
  if (answer.kind !== "answered" || answer.listing.grants === null)
    throw new Error("unusable listing");
  expect(answer.listing.links[0].grant).toMatchObject(facts);
  expect(answer.listing.grants[0]).toMatchObject({
    shareId: "share",
    generation: 1,
    status: "active",
  });
  const stored = readStoredRoster({
    ...answer.listing,
    ...secrets,
    grants: answer.listing.grants.map((row) => ({ ...row, ...secrets })),
  });
  expect(stored).toEqual(answer.listing);
  expect(JSON.stringify(stored)).not.toContain("secret");
});
