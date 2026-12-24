import { afterEach, describe, expect, it, vi } from "vitest";
import type { EngineClient } from "@dohc/workspace-engine-client/daemon";
import type { AutomationReplica, startAutomationReplicas } from "./automationReplicas";
import { RelayError } from "./errors";
import {
  ACCOUNT_VISITS_PER_ACCOUNT,
  startServerCopies,
  type CopyAutomations,
  type CopyVisitor,
} from "./serverCopies";
import type { SyncRelayStorage } from "./storage";
import type { CopyReason } from "./storage/automationWorkspaces";
import type { StorageContext } from "./storage/context";
import { closeTestStorages, testStorage } from "./testing";

afterEach(closeTestStorages);
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

const OWNER = "ana";

async function relay(
  workspaceIds: readonly string[] = ["trip"],
  ownerOf: (workspaceId: string, n: number) => string = () => OWNER,
) {
  const storage = await testStorage();
  for (const [n, workspaceId] of workspaceIds.entries()) {
    storage.workspaces.claim({ workspaceId, ownerUserId: ownerOf(workspaceId, n), createdAtMs: 1 });
    storage.claimWorkspaceIdentity({
      workspaceId,
      replicationEpoch: "epoch",
      streamIdentity: "stream",
    });
  }
  return storage;
}

async function copies(storage: SyncRelayStorage, automations?: CopyAutomations) {
  const open = new Map<string, AutomationReplica>();
  let hooks: Parameters<typeof startAutomationReplicas>[0] | undefined;
  let opens = true;
  const filling = new Set<string>();
  const pass = () => {
    const wanted = hooks!.wanted();
    for (const [workspaceId, reasons] of wanted) {
      const row = storage.joinAutomationWorkspace({ workspaceId, nowMs: 1, reasons });
      if (!row || open.has(workspaceId) || !opens) continue;
      open.set(workspaceId, {
        workspaceId,
        ownerUserId: row.ownerUserId,
        incarnation: row.incarnation,
        reasons: row.reasons,
        startedAtMs: 1,
        pulledHead: 0,
        root: "unused",
        metadataDir: "unused",
        client: {} as unknown as EngineClient,
        workspace: "handle",
        signal: new AbortController().signal,
        nextRequestId: () => 1,
        sync: async () => undefined,
        step: async () => true,
        withRecordWork: (work) => work(),
        holdsWork: false,
        busy: () => false,
      });
      hooks!.onChanged?.(workspaceId);
    }
    for (const workspaceId of [...open.keys()])
      if (!wanted.has(workspaceId)) {
        open.delete(workspaceId);
        hooks!.onChanged?.(workspaceId);
      }
  };
  const started = await startServerCopies({
    storage,
    root: "unused",
    engineExecutable: "unused",
    relayOrigin: "https://relay.example.test",
    key: new Uint8Array(32),
    namespace: "test",
    ...(automations ? { automations } : {}),
    startReplicas: async (options) => {
      hooks = options;
      return {
        unavailable: false,
        replica: (id) => open.get(id),
        reconcile: () => queueMicrotask(pass),
        deleteWorkspaces: async () => undefined,
        failedSyncs: () => new Map(),
        filling: (id) => filling.has(id),
        settled: async () => undefined,
        close: async () => undefined,
      };
    },
  });
  cleanup.push(() => started.close());
  return {
    copies: started,
    wanted: () => hooks!.wanted(),
    holdOnly: (workspaceId: string) => hooks!.holdOnly?.(workspaceId),
    lose: (workspaceId: string) => {
      open.delete(workspaceId);
    },
    holdOpens: () => {
      opens = false;
    },
    letOpen: () => {
      opens = true;
    },
    filling,
    /** A sync caught the copy up, while the pass may still be at another's. */
    fill: (workspaceId: string) => {
      filling.delete(workspaceId);
      hooks!.onFilled?.(workspaceId);
    },
  };
}

const phone = (caller = "session-1", signal = new AbortController().signal): CopyVisitor => ({
  reason: "account",
  userId: OWNER,
  caller,
  signal,
  phone: true,
});

async function refusal(promise: Promise<unknown>): Promise<RelayError> {
  const error: unknown = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  if (!(error instanceof RelayError))
    throw new Error(`Expected a relay refusal, got ${String(error)}`);
  return error;
}

describe("an account's visits to the server's copies", () => {
  it("refuses another owner's workspace, one without a sync identity, and a missing one, all alike", async () => {
    const storage = await relay(["trip", "theirs"], (id) => (id === "theirs" ? "ben" : OWNER));
    storage.workspaces.claim({ workspaceId: "unsynced", ownerUserId: OWNER, createdAtMs: 1 });
    const run = await copies(storage);
    for (const workspaceId of ["theirs", "unsynced", "missing"]) {
      const error = await refusal(
        run.copies.withServerCopy(OWNER, workspaceId, phone(), async () => undefined),
      );
      expect([error.code, error.statusCode], workspaceId).toEqual(["not_found", 404]);
    }
    expect(run.wanted()).toEqual(new Map());
    expect(storage.listAutomationWorkspaces()).toEqual([]);
  });

  it("refuses a copy whose workspace changed owner while it opened", async () => {
    const storage = await relay();
    const run = await copies(storage);
    const visit = run.copies.withServerCopy(OWNER, "trip", phone(), async () => "read");
    (storage as StorageContext).db
      .prepare("UPDATE sync_relay_workspaces SET owner_user_id = 'ben' WHERE workspace_id = 'trip'")
      .run();
    expect((await refusal(visit)).code).toBe("not_found");
  });
});

describe("a browser's search of a copy that is still filling", () => {
  it("leaves the fill to the passes, and keeps a copy that opens after it stopped waiting", async () => {
    const storage = await relay();
    const run = await copies(storage);
    run.filling.add("trip");
    run.holdOpens();
    const gone = new AbortController();
    const search = (signal = new AbortController().signal) => ({
      ...(phone("session-1", signal) as Extract<CopyVisitor, { reason: "account" }>),
      filled: true,
    });
    const work = vi.fn(async () => "found");
    const first = run.copies.withServerCopy(OWNER, "trip", search(gone.signal), work);
    await Promise.resolve();
    run.copies.hold(OWNER, "trip", true);
    gone.abort(new Error("said it is preparing"));
    await expect(first).rejects.toThrow("said it is preparing");
    // The open that search began ends before the next one asks.
    expect(run.wanted().has("trip"), "a copy that is not open takes no place").toBe(false);
    run.letOpen();
    await run.copies.withServerCopy(OWNER, "trip", phone("session-2"), async () => undefined);
    await new Promise((resolve) => setTimeout(resolve));
    expect(run.wanted().get("trip"), "kept for the next search").toEqual(["account"]);
    const second = run.copies.withServerCopy(OWNER, "trip", search(), work);
    await new Promise((resolve) => setTimeout(resolve));
    expect(work, "a search given up must not cancel the page being filled").not.toHaveBeenCalled();
    run.fill("trip");
    expect(await second).toBe("found");
  });

  it("keeps no reason for the account once Show on phone is off, even while the copy opens", async () => {
    const storage = await relay();
    const run = await copies(storage, {
      wanted: () => ["trip"],
      running: () => ["trip"],
      ready: () => false,
    });
    run.copies.hold(OWNER, "trip", true);
    expect(run.wanted().get("trip")).toEqual(["automation", "account"]);
    storage.setShowOnPhone({ userId: OWNER, workspaceId: "trip", showOnPhone: false });
    expect(run.wanted().get("trip")).toEqual(["automation"]);
  });
});

describe("a Member's visits to the owner's copies", () => {
  const ben = (caller: string, signal = new AbortController().signal): CopyVisitor => ({
    reason: "account",
    userId: "ben",
    caller,
    signal,
    phone: true,
  });

  it("count toward the Member's own limit and never the owner's, and outlast the owner hiding it", async () => {
    const ids = Array.from({ length: ACCOUNT_VISITS_PER_ACCOUNT }, (_, n) => `w-${n}`);
    const storage = await relay(ids);
    storage.setShowOnPhone({ userId: OWNER, workspaceId: "w-0", showOnPhone: false });
    const run = await copies(storage);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const visits = Array.from({ length: ACCOUNT_VISITS_PER_ACCOUNT }, (_, n) =>
      run.copies.withServerCopy(OWNER, "w-0", ben(`ben-${n}`), () => held),
    );
    await vi.waitFor(() => expect(run.copies.replica("w-0")).toBeDefined());
    const refused = await refusal(
      run.copies.withServerCopy(OWNER, "w-1", ben("ben-more"), async () => undefined),
    );
    expect(refused.message).toContain("Your account is already reading");
    for (const workspaceId of ids.slice(1))
      expect(
        await run.copies.withServerCopy(
          OWNER,
          workspaceId,
          phone(),
          async (copy) => copy.workspaceId,
        ),
      ).toBe(workspaceId);
    release();
    await Promise.all(visits);
  });
});

describe("the copies the phone's unsent writes keep", () => {
  it("restores their reasons before the first pass, and gives them places within the account's limit", async () => {
    const ids = Array.from({ length: ACCOUNT_VISITS_PER_ACCOUNT + 1 }, (_, n) => `w-${n}`);
    const storage = await relay([...ids, "hidden"]);
    for (const [n, workspaceId] of [...ids, "hidden"].entries()) {
      storage.joinAutomationWorkspace({ workspaceId, nowMs: 1, reasons: ["account"] });
      storage.endCopyReason(workspaceId, "account");
      storage.recordAccountOperation({
        accountId: OWNER,
        operationId: `write-${workspaceId}`,
        binding: { workspaceId, operation: "send", args: { n } },
        incarnation: 1,
        replicationEpoch: "epoch",
        streamIdentity: "stream",
        command: { stages: [] },
        writesMessage: true,
        nowMs: n,
      });
    }
    storage.setShowOnPhone({ userId: OWNER, workspaceId: "hidden", showOnPhone: false });
    let atStart: Array<[string, readonly CopyReason[]]> = [];
    let wanted: ReadonlyMap<string, readonly CopyReason[]> = new Map();
    const started = await startServerCopies({
      storage,
      root: "unused",
      engineExecutable: "unused",
      relayOrigin: "https://relay.example.test",
      key: new Uint8Array(32),
      namespace: "test",
      startReplicas: async (options) => {
        atStart = storage
          .listAutomationWorkspaces()
          .map((row): [string, readonly CopyReason[]] => [row.workspaceId, row.reasons]);
        wanted = options.wanted();
        return {
          unavailable: false,
          replica: () => undefined,
          reconcile: () => undefined,
          deleteWorkspaces: async () => undefined,
          failedSyncs: () => new Map(),
          filling: () => false,
          settled: async () => undefined,
          close: async () => undefined,
        };
      },
    });
    cleanup.push(() => started.close());
    expect(atStart).toEqual([
      ["hidden", []],
      ...ids.map((id): [string, CopyReason[]] => [id, ["publication"]]),
    ]);
    expect(wanted).toEqual(
      new Map(
        ids
          .slice(0, ACCOUNT_VISITS_PER_ACCOUNT)
          .map((id): [string, CopyReason[]] => [id, ["publication"]]),
      ),
    );
  });
});
