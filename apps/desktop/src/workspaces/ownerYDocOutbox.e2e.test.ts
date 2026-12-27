import { mkdir, writeFile } from "node:fs/promises";

import { join } from "node:path";
import { expect, it, vi } from "vitest";
import * as Y from "yjs";
import { parseHostEpoch } from "@dohc/live-session-contract/host-control";
import type { LiveUpdateReceipt } from "@dohc/live-session-contract/live-update-admission";
import { markdownToYDoc, yDocToMarkdown } from "@dohc/ydoc-projection";
import {
  OwnerYDocOutbox,
  type LiveObjectBinding,
  type Request,
  type Response,
} from "@dohc/workspace-engine-client";
import { deferred } from "../testing/deferred";
import { requireEngineBinaryOrSkip } from "../testing/engineBinary";
import {
  createRealDaemonLifecycle,
  createRealDaemonWorkspaceSessions,
} from "../testing/realDaemonWorkspaceSessions";
import { createWorkspaceEngineCapture } from "./workspaceEngineCapture";
import {
  OwnerKnownRefusals,
  OwnerYDocOutboxDrainer,
  type FreshOwnerAuthority,
  type OwnerYDocDelivery,
  type OwnerYDocDeliveryEnvelope,
  type OwnerYDocDeliveryResult,
} from "./ownerYDocOutbox";
import { createTestScratch } from "./testTemp";
import { appendToLine } from "../testing/noteLines";

const engine = requireEngineBinaryOrSkip();
type DaemonRequesterClient = ConstructorParameters<typeof OwnerYDocOutbox>[0];
const WORKSPACE_ID = "owner-ydoc-outbox-restart";
const LIMITS = {
  maxPendingBytes: 1_000_000,
  maxPendingAgeMs: 86_400_000,
} as const;

class AppendGate implements DaemonRequesterClient {
  private readonly gate = deferred();
  private readonly started = deferred();
  readonly seen = this.started.promise;
  readonly open = this.gate.resolve;

  constructor(private readonly inner: DaemonRequesterClient) {}

  get helloAck(): DaemonRequesterClient["helloAck"] {
    return this.inner.helloAck;
  }

  onBlob: DaemonRequesterClient["onBlob"] = (handler) => {
    if (this.inner.onBlob === undefined) {
      throw new Error("The real daemon client does not expose blob delivery.");
    }
    return this.inner.onBlob(handler);
  };

  async sendRequest(request: Request): Promise<Response> {
    if (request.method === "ydoc.ownerOutbox.append") {
      this.started.resolve();
      await this.gate.promise;
    }
    return this.inner.sendRequest(request);
  }
}

class FakeOwnerHost implements OwnerYDocDelivery {
  readonly journal: { deliveryId: string; updateDigest: string }[] = [];
  readonly delivered: OwnerYDocDeliveryEnvelope[] = [];
  readonly deliveryEpochs: number[] = [];
  readonly doc = new Y.Doc();
  authorityCalls = 0;
  readonly receipts = new Map<string, LiveUpdateReceipt>();

  async freshOwnerAuthority(): Promise<{
    kind: "authority";
    authority: FreshOwnerAuthority;
  }> {
    this.authorityCalls += 1;
    const hostEpoch = parseHostEpoch(this.authorityCalls);
    return {
      kind: "authority",
      authority: {
        value: { owner: true },
        hostEpoch,
      },
    };
  }

  async deliver(
    authority: FreshOwnerAuthority,
    envelope: OwnerYDocDeliveryEnvelope,
  ): Promise<OwnerYDocDeliveryResult> {
    this.delivered.push(envelope);
    this.deliveryEpochs.push(authority.hostEpoch);
    const stored = this.receipts.get(envelope.deliveryId);
    if (stored !== undefined) return { kind: "receipt", receipt: stored };

    Y.applyUpdate(this.doc, Y.mergeUpdates([envelope.baseUpdate, envelope.update]));
    this.journal.push({
      deliveryId: envelope.deliveryId,
      updateDigest: envelope.updateDigest,
    });
    const receipt: LiveUpdateReceipt = {
      deliveryId: envelope.deliveryId,
      updateDigest: envelope.updateDigest,
      journalCursor: 1,
      acceptingHostEpoch: authority.hostEpoch,
    };
    this.receipts.set(envelope.deliveryId, receipt);
    // The host committed and retained its receipt, but this response was lost.
    return { kind: "retry" };
  }
}

it.skipIf(engine.missing)(
  "replays one durable owner edit after main and daemon restart and reuses its delivery id after a lost receipt",
  async () => {
    const root = await createTestScratch("dohc-owner-outbox-");
    await mkdir(join(root, ".dohc", "engine"), { recursive: true });
    await writeFile(
      join(root, ".dohc", "engine", "SHADOW_CLONE"),
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "utf8",
    );
    const path = "owner-edit.md";
    const initialMarkdown = "# Owner edit\n\nBefore delivery";
    await writeFile(join(root, path), initialMarkdown, "utf8");

    const ownerDoc = markdownToYDoc(initialMarkdown);
    const baseUpdate = Y.encodeStateAsUpdate(ownerDoc);
    const baseStateVector = Y.encodeStateVector(ownerDoc);
    appendToLine(ownerDoc, 0, " after restart");
    const ownerUpdate = Y.encodeStateAsUpdate(ownerDoc, baseStateVector);
    const expectedMarkdown = yDocToMarkdown(ownerDoc);

    let lifecycle = createRealDaemonLifecycle({
      command: engine.require(),
      maxRestarts: 0,
    });
    await lifecycle.start();
    let sessions = createRealDaemonWorkspaceSessions(lifecycle);
    const workspace = {
      workspaceId: WORKSPACE_ID,
      rootPath: root,
      attachmentId: Symbol("owner-outbox-attachment"),
    };
    let capture = createWorkspaceEngineCapture({
      ...workspace,
      rustEngineSessions: sessions,
    });

    try {
      capture.observeFileEvents([{ path, operation: "update" }]);
      await capture.flush();
      const versions = await capture.listVersions();
      const mainVersion = versions.versions.find((version) => version.kind === "main");
      if (mainVersion === undefined) throw new Error("Main version was not created.");
      const objectId = await capture.fileObjectIdForPath(path);
      if (objectId === null) throw new Error("Captured file has no object ID.");
      const binding: LiveObjectBinding = {
        workspaceId: WORKSPACE_ID,
        mainVersionId: mainVersion.id,
        objectId,
        lineageClaimId: `lineage-${objectId}`,
        currentPath: path,
        selectorPaths: [path],
        restoreFenceGeneration: 0,
      };

      const appended = sessions.run(workspace, async (engineBinding) => {
        const gate = new AppendGate(engineBinding.client);
        const outbox = new OwnerYDocOutbox(gate, engineBinding.workspace);
        const append = outbox.append({
          binding,
          baseUpdate,
          appendKey: "owner-edit-1",
          update: ownerUpdate,
          limits: LIMITS,
        });
        const settled = vi.fn();
        void append.then(settled, settled);
        await gate.seen;
        expect(settled).not.toHaveBeenCalled();
        gate.open();
        const result = await append;
        outbox.dispose();
        return result;
      });
      const appendResult = await appended;

      await capture.stop();
      await sessions.closeAll();
      await lifecycle.stop();

      lifecycle = createRealDaemonLifecycle({
        command: engine.require(),
        maxRestarts: 0,
      });
      await lifecycle.start();
      sessions = createRealDaemonWorkspaceSessions(lifecycle);
      capture = createWorkspaceEngineCapture({
        ...workspace,
        rustEngineSessions: sessions,
      });

      await sessions.run(workspace, async (engineBinding) => {
        const outbox = new OwnerYDocOutbox(engineBinding.client, engineBinding.workspace);
        const host = new FakeOwnerHost();
        const refusals = new OwnerKnownRefusals();
        const firstDrainer = new OwnerYDocOutboxDrainer(
          outbox,
          appendResult.outboxId,
          host,
          refusals,
        );
        expect(await firstDrainer.drainOnce()).toBe("retry");
        firstDrainer.dispose();

        const secondDrainer = new OwnerYDocOutboxDrainer(
          outbox,
          appendResult.outboxId,
          host,
          refusals,
        );
        expect(await secondDrainer.drainOnce()).toBe("acknowledged");

        expect(host.authorityCalls).toBe(2);
        expect(host.deliveryEpochs).toEqual([1, 2]);
        expect(host.delivered).toHaveLength(2);
        expect(host.delivered[1]?.deliveryId).toBe(host.delivered[0]?.deliveryId);
        expect(host.delivered[1]?.updateDigest).toBe(host.delivered[0]?.updateDigest);
        expect(host.receipts.get(host.delivered[0]!.deliveryId)?.acceptingHostEpoch).toBe(1);
        expect(host.journal).toHaveLength(1);
        expect(yDocToMarkdown(host.doc)).toBe(expectedMarkdown);
        expect((await outbox.readPending(appendResult.outboxId)).entries).toEqual([]);
        secondDrainer.dispose();
        outbox.dispose();
      });
    } finally {
      await capture.stop().catch(() => undefined);
      await sessions.closeAll().catch(() => undefined);
      await lifecycle.stop().catch(() => undefined);
    }
  },
  120_000,
);
