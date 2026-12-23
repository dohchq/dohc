import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";

import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DaemonRefusalError,
  VERSIONED_METHOD,
  type ConflictRecord,
  type JsonObject,
  type JsonValue,
  type MomentRecord,
  type Request,
  type Response,
} from "@dohc/workspace-engine-client";
import { marker, newCanvas, print } from "@dohc/workspace-contracts/canvas";
import {
  CONFLICT_ROW_HARD_CAP_BYTES,
  RESOLVE_REQUEST_FRAME_BYTES,
  jsonStringEncodedLength,
} from "@dohc/workspace-engine-client/limits";
import {
  VersionedLoopbackEngine,
  conflictListRowForWire,
  settledConflictForWire,
  settledSnapshotForWire,
} from "@dohc/workspace-engine-client/testing";
import {
  encodedEnvelopeBytes,
  requestEnvelope,
  type EngineWorkspaceSessions,
} from "@dohc/workspace-engine-client/daemon";
import { mockDaemonSessions } from "../testing/liveEngineSessions";
import {
  createWorkspaceEngineCapture,
  type WorkspaceEngineCapture,
} from "./workspaceEngineCapture";

import { createTestScratch } from "./testTemp";

const RESTORER = { kind: "human", humanId: "local-person" } as const;

// Named-version desktop orchestration: active-version capture routing,
// merge/conflict handling, restore, and scale. The stateful
// loopback uses the daemon RPC adapters and real sha256 values, but capture and
// materialization stay desktop-owned because the loopback has no filesystem
// watcher. Production daemon-owned capture and materialization run through the
// Rust and desktop end-to-end suites.

const WORKSPACE_ID = "version-ops-test";

interface EngineMomentRow {
  versionId: string;
  path: string;
  operation: string;
  text: string;
  summary: string | null;
}

let momentQueryId = 1;

// The daemon-path reader: `moments.list` over the wire, because the loopback
// behind the daemon harness keeps its state in memory. Rows come back newest
// first and are re-sorted ascending, the order a history reads in.
//
// It reports the text each write landed, so it keeps writes alone. A delete
// repeats its preimage on the after side and a binary write has no text
// there at all, so keying on `afterText` by itself would report a removed body
// as though a write had landed it.
async function readDaemonMoments(loopback: VersionedLoopbackEngine): Promise<EngineMomentRow[]> {
  const moments: MomentRecord[] = [];
  let beforeMomentOrder: number | null = null;
  for (;;) {
    const response = await loopback.sendRequest({
      id: momentQueryId++,
      method: VERSIONED_METHOD.momentsList,
      workspace: WORKSPACE_ID,
      params: {
        ...(beforeMomentOrder === null ? {} : { beforeMomentOrder }),
      },
    });
    const page = response.result as unknown as {
      moments: MomentRecord[];
      nextBeforeMomentOrder: number | null;
    };
    moments.push(...page.moments);
    if (page.nextBeforeMomentOrder === null) break;
    beforeMomentOrder = page.nextBeforeMomentOrder;
  }
  return moments
    .filter((moment) => moment.operation === "write" && moment.afterText !== null)
    .sort((left, right) => left.momentOrder - right.momentOrder)
    .map((moment) => ({
      versionId: moment.versionId,
      path: moment.path,
      operation: moment.operation,
      text: moment.afterText as string,
      summary: moment.metadataSummary ?? null,
    }));
}

function conflictState(path: string, value: JsonValue | undefined): ConflictRecord["base"] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return {
      path,
      contentKind: "text",
      snapshot: null,
      binarySha256: null,
      binaryByteLength: null,
      binaryObjectId: null,
      binaryLatestMomentId: null,
      metadataSummary: null,
      metadataCorrelationId: null,
    };
  }
  if (typeof value.objectId !== "string" || typeof value.latestMomentId !== "string") {
    throw new Error("conflict snapshot fixture is missing required head fields");
  }
  // A binary side carries its content address and head identity, never a text
  // snapshot -- the daemon shape `conflict_state_json` emits.
  if (value.contentKind === "binary") {
    // Coercing here would turn a missing hash into the STRING "undefined" and a
    // missing length into NaN, and the fixture would sail on describing a head
    // that cannot exist. Reject, the way the object id above does.
    if (typeof value.sha256 !== "string" || typeof value.byteLength !== "number") {
      throw new Error("binary conflict fixture is missing its content address or size");
    }
    return {
      path,
      contentKind: "binary",
      snapshot: null,
      binarySha256: value.sha256,
      binaryByteLength: value.byteLength,
      binaryObjectId: value.objectId,
      binaryLatestMomentId: value.latestMomentId,
      metadataSummary: null,
      metadataCorrelationId: null,
    };
  }
  if (typeof value.text !== "string" && typeof value.byteLength !== "number") {
    throw new Error("conflict snapshot fixture is missing required text fields");
  }
  const snapshot = {
    ...value,
    metadataSummary: value.metadataSummary ?? null,
    metadataCorrelationId: value.metadataCorrelationId ?? null,
  } as NonNullable<ConflictRecord["base"]["snapshot"]>;
  return {
    path,
    contentKind: "text",
    snapshot,
    binarySha256: null,
    binaryByteLength: null,
    binaryObjectId: null,
    binaryLatestMomentId: null,
    metadataSummary: snapshot.metadataSummary ?? null,
    metadataCorrelationId: null,
  };
}

// A side is present when it holds either a text snapshot or a binary head.
// Testing only for a snapshot reads every binary side as an absent one, which
// turns "keep the other version's image" into "delete the file".
function sidePresent(side: ConflictRecord["current"]): boolean {
  return side.snapshot !== null || side.binarySha256 !== null;
}

function liveStateMatches(
  live: JsonValue,
  recorded: ConflictRecord["current"],
  targetPath: string,
): boolean {
  // A binary side is as strict as a text one: same path, same bytes, and the
  // same head identity, so a recreated same-bytes head cannot pass
  // (`live_state_matches_conflict_current` in crates/dohc-engine-domain).
  if (recorded.contentKind === "binary") {
    if (live === null || typeof live !== "object" || Array.isArray(live)) {
      return false;
    }
    return (
      live.contentKind === "binary" &&
      live.path === recorded.path &&
      live.sha256 === recorded.binarySha256 &&
      live.objectId === recorded.binaryObjectId &&
      live.latestMomentId === recorded.binaryLatestMomentId
    );
  }
  if (recorded.snapshot === null) {
    return live === null && targetPath === recorded.path;
  }
  if (live === null || typeof live !== "object" || Array.isArray(live)) {
    return false;
  }
  return (
    live.contentKind === "text" &&
    live.path === recorded.path &&
    live.objectId === recorded.snapshot.objectId &&
    live.latestMomentId === recorded.snapshot.latestMomentId &&
    live.text === recorded.snapshot.text
  );
}

// VersionedLoopbackEngine decides every merge outcome. This bridge only models
// the workspace-scoped conflict ledger that surrounds the versioned contract.
class ConflictLoopbackEngine extends VersionedLoopbackEngine {
  private readonly conflicts = new Map<string, ConflictRecord>();
  private conflictClock = 1;
  private internalRequestId = -1;

  private dropHeadAfter: string | null = null;
  conflictPageSize = Number.POSITIVE_INFINITY;

  dropHeadAfterBinaryResolve(path: string): void {
    this.dropHeadAfter = path;
  }

  // A conflict sync opened on main. The live file is its current side.
  async openSyncConflict(
    id: string,
    path: string,
    sides: {
      base: string;
      incoming: string;
      baseOrigin?: string;
      baseSummary?: string;
      baseBytes?: number;
    },
  ): Promise<void> {
    const live = await super.sendRequest({
      id: this.internalRequestId--,
      method: VERSIONED_METHOD.textRead,
      workspace: WORKSPACE_ID,
      params: { versionId: "main", path },
    });
    const current = conflictState(path, live.result);
    const side = (text: string, momentId: string, change: object = {}) =>
      conflictState(path, {
        ...(live.result as JsonObject),
        text,
        latestMomentId: momentId,
        ...change,
      });
    this.conflicts.set(this.conflictKey(WORKSPACE_ID, id), {
      id,
      workspaceId: WORKSPACE_ID,
      path,
      targetVersionId: "main",
      sourceVersionId: "main",
      createdAtMs: this.conflictClock,
      updatedAtMs: this.conflictClock++,
      status: "open",
      chosenFrom: "current",
      resolution: null,
      metadata: { origin: "sync", summary: null, correlationId: null },
      base: side(sides.base, `${id}-base`, {
        metadataOrigin: sides.baseOrigin ?? "capture",
        metadataSummary: sides.baseSummary ?? null,
        ...(sides.baseBytes === undefined ? {} : { text: null, byteLength: sides.baseBytes }),
      }),
      current,
      incoming: side(sides.incoming, `${id}-incoming`),
    });
  }

  private conflictKey(workspace: string, conflictId: string): string {
    return `${workspace}\u0000${conflictId}`;
  }

  private requiredWorkspace(request: Request): string {
    if (typeof request.workspace !== "string" || request.workspace.length === 0) {
      throw new Error("workspace-not-open");
    }
    return request.workspace;
  }

  override async sendRequest(request: Request): Promise<Response> {
    if (request.method === "conflicts.list") {
      this.requests.push(request);
      const workspace = this.requiredWorkspace(request);
      const params = request.params as JsonObject;
      const status = params.status;
      const afterConflictId = params.afterConflictId;
      let conflicts = [...this.conflicts.values()]
        .filter(
          (conflict) =>
            conflict.workspaceId === workspace &&
            (status === undefined || conflict.status === status),
        )
        .sort((left, right) => left.id.localeCompare(right.id));
      if (typeof afterConflictId === "string") {
        const index = conflicts.findIndex((conflict) => conflict.id === afterConflictId);
        conflicts = index < 0 ? conflicts : conflicts.slice(index + 1);
      }
      const page = conflicts.slice(0, this.conflictPageSize);
      const nextAfterConflictId = conflicts.length > page.length ? (page.at(-1)?.id ?? null) : null;
      return {
        id: request.id,
        result: {
          // The daemon degrades a row past the conflict row frame cap to
          // withheld metadata; modeling that here is what lets these tests
          // prove the adapter hydrates it back.
          conflicts: page.map((conflict) => conflictListRowForWire(conflict) as ConflictRecord),
          nextAfterConflictId,
        },
      };
    }

    if (request.method === "conflicts.resolve") {
      this.requests.push(request);
      const workspace = this.requiredWorkspace(request);
      const params = request.params as JsonObject;
      const local = params.local as JsonObject;
      const conflictId = String(local.conflictId);
      const key = this.conflictKey(workspace, conflictId);
      const existing = this.conflicts.get(key);
      if (!existing) throw new Error("conflict-not-found");
      const live = await super.sendRequest({
        id: this.internalRequestId--,
        method: VERSIONED_METHOD.textRead,
        workspace,
        params: {
          versionId: existing.targetVersionId,
          path: existing.path,
        },
      });
      if (!liveStateMatches(live.result, existing.current, existing.path)) {
        throw new Error("conflict-stale-target");
      }
      const resolution = String(local.resolution);
      const resolutionName =
        resolution === "keep-current"
          ? "kept-current"
          : resolution === "apply-incoming"
            ? "applied-incoming"
            : "applied-merged";
      const chosenFrom =
        resolution === "keep-current"
          ? "current"
          : resolution === "apply-incoming"
            ? "incoming"
            : "merged";
      const resolved: ConflictRecord = {
        ...existing,
        status: "resolved",
        chosenFrom,
        resolution: resolutionName,
        updatedAtMs: this.conflictClock++,
      };
      if (resolution === "keep-current") {
        this.conflicts.set(key, resolved);
        return {
          id: request.id,
          result: {
            conflict: settledConflictForWire(resolved),
            placed: true,
            write: null,
            delete: null,
          },
        };
      }

      if (resolution === "apply-incoming" && existing.incoming.contentKind === "binary") {
        const source = await super.sendRequest({
          id: this.internalRequestId--,
          method: VERSIONED_METHOD.binaryRead,
          workspace,
          params: { versionId: existing.sourceVersionId, path: existing.path },
        });
        const bytesBase64 = (source.result as JsonObject | null)?.bytesBase64;
        if (typeof bytesBase64 !== "string") {
          throw new Error(`No binary bytes for ${existing.path}.`);
        }
        await super.sendRequest({
          id: this.internalRequestId--,
          method: VERSIONED_METHOD.binaryWrite,
          workspace,
          params: {
            versionId: existing.targetVersionId,
            path: existing.path,
            bytesBase64,
            objectId: String(local.objectId),
            momentId: String(local.writeMomentId),
            origin: String(local.metadataOrigin),
          },
        });
        const placed = this.dropHeadAfter !== existing.path;
        if (!placed) {
          this.dropHeadAfter = null;
          await super.sendRequest({
            id: this.internalRequestId--,
            method: VERSIONED_METHOD.textDelete,
            workspace,
            params: {
              versionId: existing.targetVersionId,
              path: existing.path,
              origin: String(local.metadataOrigin),
            },
          });
        }
        this.conflicts.set(key, resolved);
        return {
          id: request.id,
          result: {
            conflict: settledConflictForWire(resolved),
            placed,
            write: null,
            delete: null,
          },
        };
      }

      if (resolution === "apply-incoming" && !sidePresent(existing.incoming)) {
        const deletion = !sidePresent(existing.current)
          ? null
          : await super.sendRequest({
              id: this.internalRequestId--,
              idempotencyKey: String(local.deleteMomentId),
              method: VERSIONED_METHOD.textDelete,
              workspace,
              params: {
                versionId: existing.targetVersionId,
                path: existing.path,
                origin: String(local.metadataOrigin),
                ...(typeof local.metadataSummary === "string"
                  ? { summary: local.metadataSummary }
                  : {}),
                ...(typeof local.metadataCorrelationId === "string"
                  ? { correlationId: local.metadataCorrelationId }
                  : {}),
              },
            });
        this.conflicts.set(key, resolved);
        return {
          id: request.id,
          result: {
            conflict: settledConflictForWire(resolved),
            placed: true,
            write: null,
            delete: deletion?.result ?? null,
          },
        };
      }

      // The ledger holds full bodies; withholding happens at serve time
      // (`settledConflictForWire`, `conflictListRowForWire`). A withheld side
      // here would mean the fixture lost the body it is being asked to apply.
      const incomingText = existing.incoming.snapshot?.text ?? null;
      if (resolution === "apply-incoming" && incomingText === null) {
        throw new Error("state-corrupt");
      }
      const text =
        resolution === "apply-incoming" ? (incomingText ?? "") : String(local.mergedText);
      // Only a combined body is bounded, and by the control frame that carried
      // it — the daemon puts no size check on a side choice, which sends no
      // text at all (lib.rs conflicts_resolve). What it measures is the whole
      // REQUEST: the same envelope carries two 16 KiB metadata fields and five
      // identifiers.
      //
      // The client’s own measurement, not a second model of it. Building the
      // envelope by hand here left out the nullable fields `EngineClient`
      // fills in — about sixty bytes — so at the frame boundary this fixture
      // accepted requests the shipping client refuses.
      //
      // The wire id is this request’s own: a loopback does not renumber, so
      // the envelope it would frame carries the id it received.
      const encodedRequest = encodedEnvelopeBytes(requestEnvelope(request, request.id));
      if (resolution === "apply-merged" && encodedRequest > RESOLVE_REQUEST_FRAME_BYTES) {
        throw new Error(
          `merged-text-exceeds-wire-limit: one control frame carries a resolve ` +
            `request of at most ${RESOLVE_REQUEST_FRAME_BYTES} encoded bytes, ` +
            `observed ${encodedRequest} encoded bytes for this request ` +
            `(${Buffer.byteLength(text, "utf8")} raw bytes of combined body, ` +
            `${jsonStringEncodedLength(text)} encoded)`,
        );
      }
      // The daemon settles inside the store, so `versionedText.write`'s in-band
      // request cap never bounds this body.
      const write = this.settleTextWrite({
        id: this.internalRequestId--,
        method: VERSIONED_METHOD.textWrite,
        workspace,
        params: {
          versionId: existing.targetVersionId,
          path: existing.path,
          text,
          objectId: String(local.objectId),
          momentId: String(local.writeMomentId),
          origin: String(local.metadataOrigin),
          ...(typeof local.metadataSummary === "string" ? { summary: local.metadataSummary } : {}),
          ...(typeof local.metadataCorrelationId === "string"
            ? { correlationId: local.metadataCorrelationId }
            : {}),
        },
      });
      const settled = write.result as JsonObject;
      this.conflicts.set(key, resolved);
      return {
        id: request.id,
        result: {
          conflict: settledConflictForWire(resolved),
          placed: true,
          write: {
            ...settled,
            snapshot: settledSnapshotForWire(settled.snapshot as JsonObject),
          },
          delete: null,
        },
      };
    }

    if (request.method === VERSIONED_METHOD.versionsSetArchived) {
      const workspace = this.requiredWorkspace(request);
      const params = request.params as JsonObject;
      if (params.archived === true) {
        const versionId = String(params.versionId);
        const hasOpen = [...this.conflicts.values()].some(
          (conflict) =>
            conflict.workspaceId === workspace &&
            conflict.status === "open" &&
            conflict.metadata.origin !== "sync" &&
            (conflict.sourceVersionId === versionId || conflict.targetVersionId === versionId),
        );
        if (hasOpen) {
          throw new DaemonRefusalError(
            {
              code: "INVALID_PARAMS",
              message: "version-has-open-conflicts",
              retry: "no",
            },
            null,
          );
        }
      }
      return super.sendRequest(request);
    }

    if (request.method === VERSIONED_METHOD.versionsMerge) {
      const workspace = this.requiredWorkspace(request);
      const params = request.params as JsonObject;
      const targetVersionId = String(params.targetVersionId);
      const sourceVersionId = String(params.sourceVersionId);
      const path = String(params.path);
      const liveTarget = (
        await super.sendRequest({
          id: this.internalRequestId--,
          method: VERSIONED_METHOD.textRead,
          workspace,
          params: { versionId: targetVersionId, path },
        })
      ).result;
      const liveSource = (
        await super.sendRequest({
          id: this.internalRequestId--,
          method: VERSIONED_METHOD.textRead,
          workspace,
          params: { versionId: sourceVersionId, path },
        })
      ).result;
      for (const [key, existing] of this.conflicts) {
        if (
          existing.workspaceId !== workspace ||
          existing.status !== "open" ||
          existing.metadata.origin === "sync" ||
          existing.targetVersionId !== targetVersionId ||
          existing.sourceVersionId !== sourceVersionId ||
          existing.path !== path
        ) {
          continue;
        }
        if (
          liveStateMatches(liveTarget, existing.current, path) &&
          liveStateMatches(liveSource, existing.incoming, path)
        ) {
          this.requests.push(request);
          const comparison = (
            await super.sendRequest({
              id: this.internalRequestId--,
              method: VERSIONED_METHOD.versionsCompare,
              workspace,
              params: { targetVersionId, sourceVersionId, path },
            })
          ).result;
          return {
            id: request.id,
            result: {
              status: "conflict",
              conflictId: existing.id,
              comparison,
              deduped: true,
              materializeEnqueued: false,
              materialized: false,
              materializeOutcome: "skipped",
            },
          };
        }
        this.conflicts.set(key, {
          ...existing,
          status: "resolved",
          chosenFrom: "current",
          resolution: "kept-current",
          updatedAtMs: this.conflictClock++,
        });
      }
    }

    const response = await super.sendRequest(request);
    if (request.method !== VERSIONED_METHOD.versionsMerge) return response;
    const result = response.result as JsonObject;
    if (result.status !== "conflict") return response;
    const workspace = this.requiredWorkspace(request);
    const conflictId = String(result.conflictId);
    const key = this.conflictKey(workspace, conflictId);
    if (this.conflicts.has(key)) return response;
    const params = request.params as JsonObject;
    const comparison = result.comparison as JsonObject;
    const path = String(params.path);
    const recordedAtMs = this.conflictClock++;
    this.conflicts.set(key, {
      id: conflictId,
      workspaceId: workspace,
      path,
      targetVersionId: String(params.targetVersionId),
      sourceVersionId: String(params.sourceVersionId),
      createdAtMs: recordedAtMs,
      updatedAtMs: recordedAtMs,
      status: "open",
      chosenFrom: "current",
      resolution: null,
      metadata: {
        origin: String(params.origin),
        summary: typeof params.summary === "string" ? params.summary : null,
        correlationId: typeof params.correlationId === "string" ? params.correlationId : null,
      },
      base: conflictState(path, comparison.base),
      current: conflictState(path, comparison.current),
      incoming: conflictState(path, comparison.incoming),
    });
    return response;
  }
}

async function write(root: string, path: string, contents: string) {
  const absolute = join(root, path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, contents);
}

async function writeBytes(root: string, path: string, contents: Uint8Array) {
  const absolute = join(root, path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, contents);
}

async function readText(root: string, path: string): Promise<string> {
  return readFile(join(root, path), "utf8");
}

function desktopOwnedLoopbackCapture(
  root: string,
  options: {
    attachmentId?: symbol;
    onError?: (context: string, error: unknown) => void;
    rustEngineSessions?: EngineWorkspaceSessions;
  } = {},
): WorkspaceEngineCapture {
  const {
    attachmentId = Symbol("test-workspace-attachment"),
    rustEngineSessions,
    ...rest
  } = options;
  return createWorkspaceEngineCapture({
    workspaceId: WORKSPACE_ID,
    rootPath: root,
    attachmentId,
    rustEngineSessions:
      rustEngineSessions ??
      mockDaemonSessions({
        rootPath: root,
        workspaceId: WORKSPACE_ID,
        loopback: new VersionedLoopbackEngine(),
      }),
    ...rest,
  });
}

// The daemon-adapter loopback. `requests` proves that operations cross the wire,
// while capture and disk materialization remain desktop-owned.
function desktopOwnedVersionLoopbackCapture(
  root: string,
  loopback: VersionedLoopbackEngine,
  requests?: Request[],
): WorkspaceEngineCapture {
  return desktopOwnedLoopbackCapture(root, {
    rustEngineSessions: mockDaemonSessions({
      rootPath: root,
      workspaceId: WORKSPACE_ID,
      loopback,
      requests,
    }),
  });
}

async function versionIdByName(engine: WorkspaceEngineCapture, name: string): Promise<string> {
  const { versions } = await engine.listVersions();
  const version = versions.find((entry) => entry.name === name);
  if (!version) throw new Error(`No version named ${name}`);
  return version.id;
}

describe("switchVersion", () => {
  it("swaps disk content between versions and loses nothing from either side", async () => {
    const root = await createTestScratch("dohc-version-ops-");
    await write(root, "plan.md", "v1 text\n");
    const logoBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
    await writeBytes(root, "logo.png", logoBytes);
    const engine = desktopOwnedVersionLoopbackCapture(root, new VersionedLoopbackEngine());
    engine.start();
    await engine.flush();

    await engine.createVersion("Draft");
    await write(root, "plan.md", "draft text\n");
    await write(root, "draft-only.md", "only in draft\n");
    const draftLogoBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0x02]);
    await writeBytes(root, "logo.png", draftLogoBytes);
    // The switch itself captures unsettled disk edits — no observeFileEvents here.
    const toMain = await engine.switchVersion("main");
    expect(toMain.activeVersionId).toBe("main");
    expect(await readText(root, "plan.md")).toBe("v1 text\n");
    expect(existsSync(join(root, "draft-only.md"))).toBe(false);
    expect(existsSync(join(root, "logo.png"))).toBe(true);
    expect(new Uint8Array(await readFile(join(root, "logo.png")))).toEqual(logoBytes);

    const draftId = await versionIdByName(engine, "Draft");
    const backToDraft = await engine.switchVersion(draftId);
    expect(backToDraft.activeVersionId).toBe(draftId);
    expect(await readText(root, "plan.md")).toBe("draft text\n");
    expect(await readText(root, "draft-only.md")).toBe("only in draft\n");
    expect(new Uint8Array(await readFile(join(root, "logo.png")))).toEqual(draftLogoBytes);
    await engine.stop();
  });

  it("says whether files stopped a change before or after a version was made", async () => {
    const blocked = [{ reason: "just-saved", count: 1, files: [{ path: "plan.md" }] }];
    let stopped: string | null = null;
    const loopback = new VersionedLoopbackEngine();
    const send = loopback.sendRequest.bind(loopback);
    loopback.sendRequest = async (request) =>
      request.method === stopped ? { id: request.id, result: { blocked } } : await send(request);
    const root = await createTestScratch("dohc-version-ops-");
    await write(root, "plan.md", "plan\n");
    const engine = desktopOwnedVersionLoopbackCapture(root, loopback);
    engine.start();
    await engine.flush();
    const names = async () => (await engine.listVersions()).versions.map(({ name }) => name);

    stopped = VERSIONED_METHOD.versionsCreateNamed;
    await expect(engine.createVersion("Draft")).rejects.toMatchObject({
      outcome: { kind: "blocked", files: blocked },
      versionMade: false,
    });
    expect(await names()).not.toContain("Draft");

    stopped = VERSIONED_METHOD.versionsSetActive;
    await expect(engine.createVersion("Draft")).rejects.toMatchObject({
      outcome: { kind: "blocked", files: blocked },
      versionMade: true,
    });
    expect(await names()).toContain("Draft");
    expect((await engine.listVersions()).activeVersionId).toBe("main");

    // Only the active version has files to finish.
    await expect(engine.finishVersionSwitch("main")).rejects.toMatchObject({
      outcome: { kind: "blocked", files: blocked },
    });
    expect(await engine.finishVersionSwitch(await versionIdByName(engine, "Draft"))).toBeNull();
    await engine.stop();
  });
});

describe("mergeVersionIntoMain", () => {
  it("resolves conflicts by keep-current, apply-incoming, and apply-merged", async () => {
    const root = await createTestScratch("dohc-version-ops-");
    await write(root, "a.md", "base a\n");
    await write(root, "b.md", "base b\n");
    await write(root, "c.md", "base c\n");
    const loopback = new ConflictLoopbackEngine();
    const engine = desktopOwnedVersionLoopbackCapture(root, loopback);
    engine.start();
    await engine.flush();
    await engine.createVersion("Draft");
    for (const path of ["a.md", "b.md", "c.md"]) {
      await write(root, path, `draft ${path}\n`);
    }
    await engine.switchVersion("main");
    for (const path of ["a.md", "b.md", "c.md"]) {
      await write(root, path, `main ${path}\n`);
    }
    engine.observeFileEvents([
      { path: "a.md", operation: "update" },
      { path: "b.md", operation: "update" },
      { path: "c.md", operation: "update" },
    ]);
    await engine.flush();

    const draftId = await versionIdByName(engine, "Draft");
    const merge = await engine.mergeVersionIntoMain(draftId);
    expect(merge.conflictCount).toBe(3);
    const mergeConflicts = (await engine.listOpenConflictsPage()).conflicts;
    expect(mergeConflicts).toHaveLength(3);
    const byPath = new Map(mergeConflicts.map((conflict) => [conflict.path, conflict]));

    const kept = await engine.resolveConflict(byPath.get("a.md")!.id, {
      kind: "keep-current",
    });
    expect(kept.conflict.resolution).toBe("kept-current");
    expect(kept.remaining.conflicts).toHaveLength(2);
    expect(kept.remaining.nextAfterConflictId).toBeNull();
    expect(await readText(root, "a.md")).toBe("main a.md\n");

    const incoming = await engine.resolveConflict(byPath.get("b.md")!.id, {
      kind: "apply-incoming",
    });
    expect(incoming.conflict.resolution).toBe("applied-incoming");
    expect(await readText(root, "b.md")).toBe("draft b.md\n");

    const merged = await engine.resolveConflict(byPath.get("c.md")!.id, {
      kind: "apply-merged",
      text: "combined c\n",
    });
    expect(merged.conflict.resolution).toBe("applied-merged");
    expect(merged.remaining.conflicts).toHaveLength(0);
    expect(merged.remaining.nextAfterConflictId).toBeNull();
    expect(await readText(root, "c.md")).toBe("combined c\n");
    expect((await engine.listOpenConflictsPage()).conflicts).toHaveLength(0);

    const momentsBefore = (await readDaemonMoments(loopback)).length;
    engine.observeFileEvents([
      { path: "b.md", operation: "update" },
      { path: "c.md", operation: "update" },
    ]);
    await engine.stop();
    expect(await readDaemonMoments(loopback)).toHaveLength(momentsBefore);
  });
});

describe("combineCanvasLayouts", () => {
  it("combines a canvas behind a large conflict, and leaves the ones only a person can settle", async () => {
    const root = await createTestScratch("dohc-version-ops-");
    const loopback = new ConflictLoopbackEngine();
    const engine = desktopOwnedVersionLoopbackCapture(root, loopback);
    const card = (reference: string) => ({
      id: crypto.randomUUID(),
      reference: reference.repeat(43),
      z: 1,
      bounds: { x: 0, y: 0, width: 400, height: 300 },
    });
    const canvas = (title: string) => {
      const layout = { ...newCanvas(title), cards: [card("L"), card("R"), card("T")] };
      const at = (...ys: number[]) =>
        print({
          ...layout,
          cards: layout.cards.map((c, i) => ({ ...c, bounds: { ...c.bounds, y: ys[i]! } })),
        });
      return { path: marker(layout.id), at };
    };
    const [apart, three, review] = [canvas("Apart"), canvas("Three"), canvas("Review")];
    const [served, mixed] = [canvas("Served"), canvas("Mixed")];
    await write(root, "notes.md", "notes\n");
    await write(root, apart.path, apart.at(10, 0, 0));
    await write(root, three.path, three.at(10, 0, 0));
    await write(root, review.path, review.at(10, 0, 30));
    await write(root, served.path, served.at(10, 0, 0));
    await write(root, mixed.path, mixed.at(10, 0, 30));
    engine.start();
    await engine.flush();

    // Large enough that a page with bodies ends after it.
    await loopback.openSyncConflict("conflict-a", "notes.md", {
      base: "notes\n",
      incoming: "their notes\n",
      baseBytes: CONFLICT_ROW_HARD_CAP_BYTES,
    });
    await loopback.openSyncConflict("conflict-b", apart.path, {
      base: apart.at(0, 0, 0),
      incoming: apart.at(0, 20, 0),
    });
    // Two other computers changed this one.
    await loopback.openSyncConflict("conflict-c", three.path, {
      base: three.at(0, 0, 0),
      incoming: three.at(0, 20, 0),
    });
    await loopback.openSyncConflict("conflict-d", three.path, {
      base: three.at(0, 0, 0),
      incoming: three.at(0, 0, 30),
    });
    // Another computer's result. Its base has a move this file never got.
    await loopback.openSyncConflict("conflict-e", review.path, {
      base: review.at(0, 20, 0),
      incoming: review.at(10, 20, 0),
      baseOrigin: "sync",
    });

    // Its move and its result arrived together. Combining the move would leave the result stale.
    await loopback.openSyncConflict("conflict-g", mixed.path, {
      base: mixed.at(0, 0, 0),
      incoming: mixed.at(0, 20, 0),
    });
    await loopback.openSyncConflict("conflict-h", mixed.path, {
      base: mixed.at(0, 20, 0),
      incoming: mixed.at(10, 20, 0),
      baseOrigin: "sync",
    });
    // Both changed a save the server made.
    await loopback.openSyncConflict("conflict-f", served.path, {
      base: served.at(0, 0, 0),
      incoming: served.at(0, 20, 0),
      baseOrigin: "sync",
      baseSummary: "Moved widgets",
    });

    expect(await engine.combineCanvasLayouts()).toBe(2);
    expect(await readText(root, apart.path)).toBe(apart.at(10, 20, 0));
    expect(await readText(root, served.path)).toBe(served.at(10, 20, 0));
    expect(await readText(root, three.path)).toBe(three.at(10, 0, 0));
    expect(await readText(root, review.path)).toBe(review.at(10, 0, 30));
    expect(await readText(root, mixed.path)).toBe(mixed.at(10, 0, 30));
    expect(await engine.countOpenConflicts()).toBe(6);
    await engine.stop();
  });
});

describe("updateVersionFromMain", () => {
  async function draftAndMainChanged(draftText: string | null) {
    const root = await createTestScratch("dohc-version-ops-");
    await write(root, "plan.md", "base\n");
    const engine = desktopOwnedVersionLoopbackCapture(root, new ConflictLoopbackEngine());
    engine.start();
    await engine.flush();
    await engine.createVersion("Draft");
    if (draftText !== null) {
      await write(root, "plan.md", draftText);
      engine.observeFileEvents([{ path: "plan.md", operation: "update" }]);
      await engine.flush();
    }
    await engine.switchVersion("main");
    await write(root, "plan.md", "main\n");
    engine.observeFileEvents([{ path: "plan.md", operation: "update" }]);
    await engine.flush();
    return { root, engine, draftId: await versionIdByName(engine, "Draft") };
  }

  it("refuses to update, merge, or switch to an archived version until it is restored", async () => {
    const { engine, draftId } = await draftAndMainChanged(null);
    await expect(engine.setVersionArchived("main", true)).rejects.toThrow(
      "Main can't be archived.",
    );
    await engine.switchVersion(draftId);
    await expect(engine.setVersionArchived(draftId, true)).rejects.toThrow(
      "Switch to another version before archiving this one.",
    );
    await engine.switchVersion("main");
    await engine.setVersionArchived(draftId, true);
    expect((await engine.listVersions()).versions.find((v) => v.id === draftId)).toBeUndefined();
    expect(
      (await engine.listVersions({ includeArchived: true })).versions.find(
        (version) => version.id === draftId,
      )?.archivedAtMs,
    ).toEqual(expect.any(Number));
    await expect(engine.updateVersionFromMain(draftId)).rejects.toThrow(
      'Restore version "Draft" before updating it.',
    );
    await expect(engine.switchVersion(draftId)).rejects.toThrow(
      'Restore version "Draft" before switching to it.',
    );
    await engine.setVersionArchived(draftId, false);
    expect((await engine.updateVersionFromMain(draftId)).mergedFileCount).toBe(1);
    await engine.stop();
  });

  it("lets Draft B merge and update while Draft A has an open conflict, and supersedes stale conflicts", async () => {
    const { root, engine, draftId: draftA } = await draftAndMainChanged("draft-a\n");
    await engine.createVersion("Draft B");
    const draftB = await versionIdByName(engine, "Draft B");
    await write(root, "b-only.md", "from B\n");
    engine.observeFileEvents([{ path: "b-only.md", operation: "update" }]);
    await engine.flush();
    await engine.switchVersion("main");

    expect((await engine.mergeVersionIntoMain(draftA)).conflictCount).toBe(1);
    expect((await engine.mergeVersionIntoMain(draftB)).mergedFileCount).toBe(1);
    expect(await readText(root, "b-only.md")).toBe("from B\n");
    expect((await engine.updateVersionFromMain(draftB)).conflictCount).toBe(0);
    expect(
      (
        await engine.listOpenConflictsPage(undefined, {
          sourceVersionId: draftB,
          targetVersionId: "main",
        })
      ).conflicts,
    ).toHaveLength(0);
    expect(
      (
        await engine.listOpenConflictsPage(undefined, {
          sourceVersionId: draftA,
          targetVersionId: "main",
        })
      ).conflicts,
    ).toHaveLength(1);

    // Edit Main to match Draft A, making Draft A's open conflict stale; rerunning supersedes it.
    await write(root, "plan.md", "draft-a\n");
    engine.observeFileEvents([{ path: "plan.md", operation: "update" }]);
    await engine.flush();
    expect((await engine.mergeVersionIntoMain(draftA)).conflictCount).toBe(0);
    expect((await engine.listOpenConflictsPage()).conflicts).toHaveLength(0);
    await engine.stop();
  });
});

describe("restoreFileToBeforeMoment", () => {
  it("restores a binary file to prior bytes byte-exactly", async () => {
    const root = await createTestScratch("dohc-version-ops-");
    const before = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
    const after = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x02]);
    await writeBytes(root, "logo.png", before);
    const engine = desktopOwnedVersionLoopbackCapture(root, new VersionedLoopbackEngine());
    engine.start();
    await engine.flush();
    await writeBytes(root, "logo.png", after);
    engine.observeFileEvents([{ path: "logo.png", operation: "update" }]);
    await engine.flush();

    const page = await engine.listMoments({ limit: 10 });
    const update = page.moments.find(
      (moment) => moment.path === "logo.png" && moment.contentKind === "binary",
    );
    expect(update).toBeTruthy();
    const restored = await engine.restoreFileToBeforeMoment(update!.id, RESTORER);

    expect(restored.restored).toBe("text");
    expect(Buffer.from(await readFile(join(root, "logo.png")))).toEqual(before);
    await engine.stop();
  });
});
