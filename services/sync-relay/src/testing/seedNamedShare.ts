import type { SyncRelayShareRow, SyncRelayStorage } from "../storage";

export type TestGrantAccess = "view" | "comment" | "edit" | "read-only" | "read-write";

export function seedNamedShare(
  storage: SyncRelayStorage,
  input: SyncRelayShareRow & {
    grantId: string;
    principalUserId: string;
    access: TestGrantAccess;
  },
): boolean {
  const { grantId, principalUserId, access, ...share } = input;
  return storage.createShare({
    share,
    grant: {
      grantId,
      shareId: share.shareId,
      principalKind: "user",
      principalUserId,
      principalEmail: null,
      access,
      generation: 1,
      status: "active",
      createdAtMs: share.createdAtMs,
      revokedAtMs: null,
      parentGrantId: null,
    },
  });
}
