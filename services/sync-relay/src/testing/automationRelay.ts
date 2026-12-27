import type { AddressInfo } from "node:net";
import { serveFetchHandler } from "@dohc/service-http";
import {
  AUTOMATION_REPLICA_BEARER_PREFIX,
  authorizeAutomationReplication,
  carriesAutomationReplicaBearer,
} from "../automationReplicaCredential";
import { DiscussionActivityHub } from "../discussionActivity";
import { streamsRequestBody } from "../relayRoutes";
import type { SyncRelayHandler } from "../server";
import type { ServiceHostCredentialKey } from "../serviceHostCredential";
import { createServiceHostReplication } from "../serviceHostReplication";
import type { SyncRelayStorage } from "../storage";

/** Mount the relay and the server's automation replica on one loopback port. */
export async function startAutomationRelay({
  storage,
  relay,
  key,
  namespace,
  cleanup,
}: ServiceHostCredentialKey & {
  storage: SyncRelayStorage;
  relay: SyncRelayHandler;
  cleanup: Array<() => Promise<void>>;
}) {
  const replicas = createServiceHostReplication({
    activity: new DiscussionActivityHub(),
    storage,
    prefix: AUTOMATION_REPLICA_BEARER_PREFIX,
    authorize: (credential) =>
      authorizeAutomationReplication(storage, { key, namespace, ...credential }),
  });
  const http = serveFetchHandler({
    handler: (request) =>
      carriesAutomationReplicaBearer(request.headers) ? replicas(request) : relay(request),
    streamBody: streamsRequestBody,
    maxBodyBytes: () => 21 * 1024 * 1024,
    oversized: () => new Response(null, { status: 413 }),
    failure: () => new Response(null, { status: 500 }),
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => {
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  return `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
}
