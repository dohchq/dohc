import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { yDocToMarkdown, markdownToYDoc } from "./import-export.js";
import { prepareHostProof, registerHostNote } from "./configuredHostTestSupport.js";
import { openRelayDeployment } from "../../../services/sync-relay/src/relayDeployment.js";
import { startServiceLiveHost } from "../../../services/sync-relay/src/serviceLiveHost.js";
import { createNamedFrameChanges } from "../../../services/sync-relay/src/liveHostChanges.js";

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

it("bootstraps and applies through a configured production daemon, then continues after a restart", async () => {
  const executable = process.env.DOHC_SERVICE_HOST_PROOF_BINARY
    ? resolve(process.env.DOHC_SERVICE_HOST_PROOF_BINARY)
    : undefined;
  const expectedHash = process.env.DOHC_SERVICE_HOST_PROOF_SHA256;
  const output = process.env.DOHC_SERVICE_HOST_PROOF_OUTPUT;
  if (!executable || !expectedHash || !output)
    throw new Error("Pinned service host proof inputs are required.");
  expect(hash(readFileSync(executable))).toBe(expectedHash.toLowerCase());
  mkdirSync(output, { recursive: true });
  const {
    root,
    workspace,
    mainVersionId,
    deploymentConfig,
    deployment: initialDeployment,
  } = await prepareHostProof(output, executable);
  let deployment = initialDeployment;
  const serviceConfig = join(root, "service.json");
  writeFileSync(
    serviceConfig,
    JSON.stringify({
      version: 1,
      engineExecutable: executable,
      hostId: "service",
      instanceId: "instance",
      workspaces: [{ root: workspace, workspaceId: "workspace", maxRegistrations: 8 }],
      settlement: { maxApplicationsPerSettlement: 8 },
      sync: {
        policy: {
          maxClientVectorBytes: 100_000,
          maxHostVectorBytes: 100_000,
          maxOutputBytes: 1_000_000,
          maxReadBytes: 4_000_000,
        },
        workingReserveBytes: 4_000_000,
      },
      ingress: {
        aggregateBytes: 512 * 1024 * 1024,
        applicationWorkingReserveBytes: 8 * 1024 * 1024,
        maxUploads: 2,
        uploadDeadlineMs: 30_000,
      },
      client: {
        aggregateBytes: 200_000_000,
        maxUploads: 2,
        connectTimeoutMs: 30_000,
        requestDeadlineMs: 30_000,
      },
    }),
  );
  const doc = markdownToYDoc("Hello");
  const frameChanges = createNamedFrameChanges(32);
  let active: Awaited<ReturnType<typeof startServiceLiveHost>> | undefined;
  const results: unknown[] = [];
  try {
    const { storage } = deployment;
    expect(
      storage.workspaces.claim({ workspaceId: "workspace", ownerUserId: "owner", createdAtMs: 1 }),
    ).toBe("created");
    expect(
      storage.provisionLiveHostControl({
        mode: "service",
        hostId: "service",
        updatedAtMs: 1,
        guard: storage.captureStanding(),
      }).ok,
    ).toBe(true);
    active = await startServiceLiveHost({
      trustedAccount: (accountId) => ({ accountId, name: "Owner" }),
      configPath: serviceConfig,
      ...deployment,
      frameChanges,
    });
    const { document, actor, admit } = registerHostNote(
      storage,
      active.coordinate,
      mainVersionId,
      doc,
    );
    const firstDigest = admit(deployment.storage, "delivery");
    const first = await active.drain(document);
    expect(first).toMatchObject({
      kind: "done",
      terminalReceipt: { deliveryId: "delivery", updateDigest: firstDigest },
    });
    const readAccepted = async () => {
      const current = deployment.storage.resolveCurrentLiveDocumentBinding({ document, actor });
      if (current.kind !== "current") throw new Error("Live authority unavailable.");
      const capture = await active!.captureNative(current.binding);
      const request = () => ({
        id: capture.nextRequestId(),
        workspace: capture.workspace,
        registrationId: capture.registrationId,
        deadlineMs: capture.deadlineMs,
      });
      const sync = await capture.client.openLiveAppliedSync(request(), Uint8Array.of(0), {
        maxInputBytes: 100_000,
        maxOutputBytes: 1_000_000,
      });
      const browser = new Y.Doc();
      try {
        Y.applyUpdate(browser, sync.missingStateUpdate);
        expect(yDocToMarkdown(browser)).toBe(yDocToMarkdown(doc));
      } finally {
        browser.destroy();
      }
      return { capture, request, sync };
    };
    const firstReader = await readAccepted();
    const firstSettlement = await active.settle(document);
    expect(firstSettlement).toMatchObject({ materialized: true });
    expect(firstReader.capture.invalidated.aborted).toBe(false);
    expect((await active.captureNative(firstReader.capture.binding)).registrationId).toBe(
      firstReader.capture.registrationId,
    );
    expect(readFileSync(join(workspace, "docs/a.md"), "utf8")).toBe(yDocToMarkdown(doc));
    results.push({
      round: 1,
      coordinate: active.coordinate,
      result: first,
      settlement: firstSettlement,
    });
    await active.close();
    active = undefined;
    expect(firstReader.capture.invalidated.aborted).toBe(true);
    deployment.storage.close();
    deployment = openRelayDeployment(deploymentConfig);
    active = await startServiceLiveHost({
      trustedAccount: (accountId) => ({ accountId, name: "Owner" }),
      configPath: serviceConfig,
      ...deployment,
      frameChanges,
    });
    const second = await active.drain(document);
    expect(second).toEqual(first);
    expect(await active.settle(document)).toEqual(firstSettlement);
    results.push({ round: 2, coordinate: active.coordinate, result: second });
    const secondReader = await readAccepted();
    const secondDigest = admit(deployment.storage, "after-restart");
    const continued = await active.drain(document);
    expect(continued).toMatchObject({
      kind: "done",
      terminalReceipt: { deliveryId: "after-restart", updateDigest: secondDigest },
    });
    const nextApplied = await secondReader.capture.client.readNextLiveApplied(
      secondReader.request(),
      secondReader.sync.position,
      1_000_000,
    );
    expect(nextApplied).toMatchObject({
      ack: { deliveryId: "after-restart", updateDigest: secondDigest },
    });
    const browser = new Y.Doc();
    try {
      Y.applyUpdate(browser, secondReader.sync.missingStateUpdate);
      Y.applyUpdate(browser, nextApplied!.updateBytes);
      expect(yDocToMarkdown(browser)).toBe(yDocToMarkdown(doc));
    } finally {
      browser.destroy();
    }
    expect(secondReader.capture.invalidated.aborted).toBe(false);
    const continuedSettlement = await active.settle(document);
    expect(continuedSettlement).toMatchObject({
      previousCursor: 1,
      terminalCursor: 2,
      applicationCount: 1,
      materialized: true,
    });
    expect(readFileSync(join(workspace, "docs/a.md"), "utf8")).toBe(yDocToMarkdown(doc));
    results.push({ round: 2, continued, settlement: continuedSettlement });
    await active.close();
    active = undefined;
    const engine = new DatabaseSync(join(workspace, ".dohc", "engine", "engine.db"), {
      readOnly: true,
    });
    try {
      const applications = engine
        .prepare(
          "SELECT delivery_id, update_digest FROM live_device_update_applications ORDER BY journal_cursor",
        )
        .all();
      expect(applications).toEqual([
        { delivery_id: "delivery", update_digest: firstDigest },
        { delivery_id: "after-restart", update_digest: secondDigest },
      ]);
      expect(
        engine.prepare("SELECT COUNT(*) AS count FROM live_device_bootstraps").get()!.count,
      ).toBe(1);
      expect(
        engine.prepare("SELECT COUNT(*) AS count FROM live_device_settlements").get()!.count,
      ).toBe(2);
      results.push({ applications });
    } finally {
      engine.close();
    }
    expect(hash(readFileSync(executable))).toBe(expectedHash.toLowerCase());
    writeFileSync(
      join(root, "result.json"),
      JSON.stringify({ verdict: "PASS", executable, sha256: expectedHash, results }, null, 2),
    );
  } finally {
    await active?.close();
    deployment.storage.close();
    doc.destroy();
  }
}, 90_000);
