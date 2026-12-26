import { DiscussionActivityHub } from "./discussionActivity";
import { binding, scope, type fixture } from "./liveTickets.test-helper";
import {
  authorizeServiceHostReplication,
  type ServiceHostCredentialKey,
} from "./serviceHostCredential";
import { createServiceHostReplication } from "./serviceHostReplication";
import type { SyncRelayStorage } from "./storage";

export function seedHostWorkspace(f: Awaited<ReturnType<typeof fixture>>) {
  f.storage.claimWorkspaceIdentity({
    workspaceId: scope.workspaceId,
    replicationEpoch: "epoch",
    streamIdentity: "stream",
  });
  f.raw
    .prepare(
      "INSERT INTO sync_relay_log(workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,relay_seq) VALUES (?,'owner',0,'moment.append','{}',1,1)",
    )
    .run(scope.workspaceId);
  f.raw
    .prepare("INSERT OR REPLACE INTO sync_relay_current_files VALUES (?,'main',?,?,'text',1)")
    .run(scope.workspaceId, binding.currentPath, "b".repeat(64));
}

export function serviceReplication(storage: SyncRelayStorage, config: ServiceHostCredentialKey) {
  return createServiceHostReplication({
    activity: new DiscussionActivityHub(),
    storage,
    prefix: "dohc-service-v1.",
    hostedFeed: true,
    authorize: (input) => authorizeServiceHostReplication(storage, { ...config, ...input }),
  });
}
