# Rehearse loss of the primary relay disk

Use three empty, disposable Linux nodes reserved for this drill and a separate observer.
Keep every service and public endpoint off. The test uses fictional work and the relay's storage and request handlers with test identities.
Never run it on a deployment. It cannot authorize a promotion or a return to service.

## Prepare an isolated lab

Use the same commit and dependencies on each node. Build `pnpm --filter @dohc/app-backend-runtime build` and `pnpm --filter @dohc/sync-relay build`.
Use a recent DRBD 9 kernel module, drbd-utils 9.33.0 and util-linux with JSON output.
Record the exact build, kernel, disk cache and flush settings and the independent failure domain for each data-bearing disk.
Run the test under the same numeric Linux UID on both nodes, with permission to inspect DRBD and write only the fixture and its observation.
Synchronize the node and observer clocks and record any offset before measuring the cut interval.

Have the storage operator provision a fully synchronized resource named `dohc-recovery-lab`.
Use a three-node mesh with node IDs 0, 1 and 2, volume 0, minor 77, protocol C on both connections per node and dual primaries disabled.
Set `auto-promote no`, `quorum majority`, `quorum-minimum-redundancy 2`, `on-no-quorum suspend-io` and `on-no-data-accessible suspend-io`.
Enable disk and metadata flushes. Require flush or barrier write ordering and disks that honor those operations.
Do not configure boot mounts, restart policies, automatic promotion or automatic split-brain resolution.

Mount the resource on node 0 only, at `/mnt/dohc-recovery-lab` using the DRBD device `/dev/drbd77` and ext4 with barriers enabled.
Keep the filesystem UUID separately and set `DOHC_LAB_UUID` to it on each test node.
Mount the observer's empty private directory at `/mnt/dohc-observer` on a separate device that survives removal of node 0.
It must support exclusive file creation, protected permissions and file and directory sync.
Keep the observer and console log outside all three data volumes.

The fixture checks the live device, options, role, quorum, current peer and mount before use.
A backing disk can have the very same filesystem UUID. Never mount by UUID or mount a backing disk.
The checks cannot prove physical isolation, flush behavior or that an unreachable node has actually been fenced.

## Lose the primary

1. Leave node 1 connected. For the stale-peer case isolate node 2 from replication before the writes.
   Keep the observer online. On node 0 run

   ```sh
   DOHC_REPLICA_DRILL=seed pnpm --filter @dohc/sync-relay exec vitest run src/relayRecoveryDrill.test.ts --disableConsoleIntercept
   ```

2. At **Last confirmation recorded**, retain the printed digest independently.
   Immediately cut power to the disposable node 0 and withhold its disk. Do not stop the process or unmount cleanly.
   The writer deliberately holds its handles open. A normal exit or the five-minute timeout invalidates the run.
   Measure from **Final acknowledgement (UTC)** to the controller's power cut. The test syncs its witness during this interval.
3. Confirm the old node is powered off and cannot restart or access storage, clients or database connections.
   Require independent fencing evidence from the lab controller. A disconnected peer or a local file lock is insufficient.
   Keep node 0 fenced. If node 2 was isolated, record its state and require that ordinary promotion while isolated refuses.
   Never force a promotion, choose a sync source by hand or discard a generation.
4. Reconnect nodes 1 and 2. Require normal quorum and successful resynchronization from the current copy, with both disks up to date.
   If this cannot be established, stop. Only then have the storage operator promote node 1 normally and mount the DRBD device there.
   Use the same observer mount, now read-only. Set `DOHC_LAB_OBSERVATION` to the digest retained by the independent observer.
5. On node 1 run

   ```sh
   DOHC_REPLICA_DRILL=verify pnpm --filter @dohc/sync-relay exec vitest run src/relayRecoveryDrill.test.ts
   ```

Require the replica test itself to pass. Before opening the relay for writes it compares the observer's digest, deployment identity and exact stamp and nonce on both stores.
The test repeats the [fictional relay checks](../how-to/self-host-recovery.md#rehearse-a-relay-repair-with-fictional-work) for both orders and retries, named and link revocations, attachment bytes, file and record history, chat, reconstructed page and expired and current canvas app launches.
Preserve the result and the evidence of fencing and resynchronization. The observer file contains private test data. Dispose of it with the lab.

## Interrupt protection on an active writer

Run each of `repeat-edit`, `repeat-order` and `new-order` in place of `seed` twice, starting each run with a fresh fixture and both peers connected.
Capture stdout and stderr on the independent observer in a separate console log for each fault.
Only `seed` writes the observer file. The partition probes report their outcomes to the console before cleanup.
Prepare the fault in advance. Both order probes have 25 seconds from the start of the warm retry to issue the isolated request.
The worker can retire after 30 idle seconds. If the window expires, discard the run and retry with a fresh fixture.

1. Set `DOHC_LAB_FAULT=orderly`. At the prompt disconnect node 2 cleanly through DRBD, record the state, then disconnect node 1 cleanly.
   A negotiated departure can change which disks count toward quorum.
2. Set `DOHC_LAB_FAULT=abrupt`. At the prompt interrupt both replication links to node 0 together on the disposable network, without a DRBD disconnect, demotion or graceful shutdown.

Keep the fault in place while collecting the console outcome. Save the controller events and DRBD status for each case.
Once no peer reports a connection, the probe immediately rereads the status because DRBD collects the fields separately.
An isolated primary still reporting quorum or failing to suspend I/O for lack of quorum is **UNSAFE**. Stop that run immediately.
Only a suspended primary proceeds to the request. A timeout with a peer still connected leaves the fault unverified.
For `new-order`, **NEW CONFIRMATION** means the isolated writer accepted new work.
For `repeat-order` and `repeat-edit`, **REPLAYED EARLIER CONFIRMATION** means the writer returned a receipt for work accepted before isolation.
Cached receipts can still be returned even when disk I/O is suspended. A replay alone gives no evidence of lost work.
Both successes fail the requirement to wait or refuse while isolated.
After **Starting the request**, record a live blocked request as pending only while it is observable.
Record an explicit refusal as refused. A thrown error, timeout, crash or missing result is inconclusive.
An unanswered operation may be present later. Reconcile by the original operation identity.
Fence the old writer before disposing of each lab. A suspended filesystem may also block cleanup.

## Keep traffic closed

This lab does not test a running release, boot and upgrade ordering, existing client connections, account commits, live host acknowledgements or automation data.
It has no automatic failover or continuous protection check. The observer compares a single quiescent point. Losing the observer or its last digest prevents verification.
Before service recovery, prove independent account currency and identity separately, including that removed sessions stay unusable.
Prove that the intended devices are mounted inside the actual services, former writers are fenced, two current copies are durable before new work, and retries cannot be confirmed from stale caches.
On real clients, reconnect to the same deployment, reconcile unanswered operations with the same identifiers and recheck revoked access before resuming work.
