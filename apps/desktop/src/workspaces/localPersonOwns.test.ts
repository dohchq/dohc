import { expect, it } from "vitest";
import type { CloudCredentials } from "./cloudCredentialStore";
import { localPersonOwnsWorkspace } from "./localPersonOwns";

const credentials: CloudCredentials = {
  serverUrl: "https://cloud.test",
  userId: "owner",
  email: "owner@example.com",
  token: "token",
};
const remote = { serverUrl: "https://cloud.test/", ownerUserId: "owner" };

it.each(["remote", "pausedRemote"] as const)(
  "with %s, accepts only the owning account on its server, and never for a shared view",
  (field) => {
    const workspace = { [field]: remote };
    expect(localPersonOwnsWorkspace(workspace, credentials)).toBe(true);
    expect(localPersonOwnsWorkspace(workspace, { ...credentials, userId: "other" })).toBe(false);
    expect(
      localPersonOwnsWorkspace(workspace, { ...credentials, serverUrl: "https://other.test" }),
    ).toBe(false);
    const shareView = {
      shareId: "share-1",
      granterEmail: credentials.email,
      genericChatWritable: false,
      grantedSelector: { paths: [], versionId: "main", access: "view" as const },
    };
    expect(localPersonOwnsWorkspace({ ...workspace, shareView }, credentials)).toBe(false);
  },
);

it("accepts this computer's person for a never-synced workspace", () => {
  expect(localPersonOwnsWorkspace({}, null)).toBe(true);
  expect(localPersonOwnsWorkspace({}, credentials)).toBe(true);
});
