import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { ServerDerivedLiveUpdateAuthority } from "@dohc/live-session-contract/live-update-admission";
import { openSyncRelayStorage } from "../storage";
import type { StorageContext } from "./context";
import { deriveLiveAuthorSnapshot, ensureLiveLinkPublicPrincipal } from "./liveAuthorSnapshot";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanups.splice(0).reverse()) close();
});
const account = { accountId: "owner", name: "Trusted owner" };
const owner: ServerDerivedLiveUpdateAuthority = {
  principalKind: "owner",
  principalId: "owner",
  grantId: null,
  grantGeneration: null,
};
const link: Extract<ServerDerivedLiveUpdateAuthority, { principalKind: "named" | "link" }> = {
  principalKind: "link",
  principalId: "principal-private",
  grantId: "grant-private",
  grantGeneration: 1,
};
const agent = { agentId: "writer", agentName: "Writer", onBehalfOf: "owner", depth: 1 };

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "live-author-snapshot-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const storage = openSyncRelayStorage(join(directory, "relay.sqlite")) as StorageContext;
  cleanups.push(() => storage.close());
  storage.workspaces.claim({ workspaceId: "workspace", ownerUserId: "owner", createdAtMs: 1 });
  storage.createShare({
    share: {
      shareId: "share",
      workspaceId: "workspace",
      granterUserId: "owner",
      selectorJson: JSON.stringify({ paths: ["docs"], versionId: null }),
      createdAtMs: 1,
    },
    grant: {
      grantId: link.grantId,
      shareId: "share",
      principalKind: "user",
      principalUserId: "reader",
      principalEmail: null,
      access: "edit",
      generation: 1,
      status: "active",
      createdAtMs: 1,
      revokedAtMs: null,
      parentGrantId: null,
    },
  });
  storage.db
    .prepare(
      "UPDATE sync_relay_share_grants SET principal_kind='link',principal_user_id=NULL WHERE grant_id=?",
    )
    .run(link.grantId);
  storage.db
    .prepare(`INSERT INTO sync_relay_link_principals (
    principal_id,grant_id,mint_generation,profile_token_hash,display_name,created_at_ms,blocked_at_ms,discussion_revision,storage_bytes)
    VALUES (?,?,1,'profile-private','Sam',1,NULL,0,256)`)
    .run(link.principalId, link.grantId);
  return storage;
}

it("refuses a principal from another grant and detects a damaged mapping", () => {
  const storage = fixture();
  expect(() =>
    storage.tx(() => ensureLiveLinkPublicPrincipal(storage, { ...link, grantId: "other-grant" })),
  ).toThrow(/unavailable/);
  storage.tx(() => ensureLiveLinkPublicPrincipal(storage, link));
  storage.workspaces.claim({
    workspaceId: "other-workspace",
    ownerUserId: "other-owner",
    createdAtMs: 1,
  });
  storage.db
    .prepare("UPDATE sync_relay_app_public_principals SET workspace_id='other-workspace'")
    .run();
  expect(() => storage.tx(() => ensureLiveLinkPublicPrincipal(storage, link))).toThrow(/damaged/);
});

it("requires the authenticated account to match, even when the recording context matches", () => {
  const storage = fixture(),
    context = { kind: "account" as const, accountId: "owner", agent };
  expect(deriveLiveAuthorSnapshot(storage, owner, context)).toEqual([]);
  expect(
    deriveLiveAuthorSnapshot(storage, owner, context, { ...account, accountId: "other" }),
  ).toEqual([]);
  expect(deriveLiveAuthorSnapshot(storage, link, context, account)).toEqual([]);
});
