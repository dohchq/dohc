import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { LiveObjectBinding } from "@dohc/live-session-contract/live-object-binding";
import { createLiveHostReports } from "./namedLiveHostReports.js";
import { createNamedFrameChanges, type NamedFrameNativeHost } from "./namedLiveFrameHost.js";
import { createLiveTickets } from "./liveTickets.js";
import { audience, binding, fixture, host, key, scope } from "./liveTickets.test-helper.js";
import type { LiveHostConnectionCoordinate } from "./storage.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const allow = () => undefined;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function nativeHost(
  change: Partial<Pick<NamedFrameNativeHost, "binding" | "coordinate" | "invalidated">> = {},
): NamedFrameNativeHost {
  return {
    workspace: "native-handle",
    registrationId: 1,
    binding: { ...binding, selectorPaths: [binding.currentPath] },
    coordinate: { ...host },
    invalidated: new AbortController().signal,
    changes: createNamedFrameChanges(1),
    deadlineMs: 1000,
    nextRequestId: () => 1,
    drain: async () => undefined,
    client: {
      openLiveAppliedSync: async () => {
        throw new Error("Native sync is not part of host report tests.");
      },
      readNextLiveApplied: async () => null,
      readLiveApplicationAck: async () => null,
    },
    ...change,
  };
}

async function setup() {
  const state = await fixture();
  cleanups.push(() => state.close());
  const captureNative = vi.fn<
    (binding: LiveObjectBinding, signal: AbortSignal) => Promise<NamedFrameNativeHost>
  >(async () => nativeHost());
  const reports = createLiveHostReports({ storage: state.storage, captureNative });
  return {
    ...state,
    captureNative,
    reports,
    tickets: createLiveTickets({ storage: state.storage, audience, key, hostReports: reports }),
  };
}
type Fixture = Awaited<ReturnType<typeof setup>>;

function beginTransition(f: Fixture) {
  const begun = f.storage.beginLiveHostTransition({
    from: host,
    toMode: "service",
    toHostId: "service-1",
    transitionId: "transition-1",
    startedAtMs: 3,
    guard: allow,
  });
  if (!begun.ok || begun.snapshot.transition === null) throw new Error("fixture transition failed");
  return begun.snapshot.transition.transitionGeneration;
}

const ticketCount = (f: Fixture) =>
  f.raw.prepare("SELECT count(*) AS count FROM sync_relay_live_session_tickets").get();

const changedDuringCapture: Record<string, (f: Fixture) => void> = {
  "draining host": (f) => {
    beginTransition(f);
  },
  "revoked grant": (f) =>
    f.raw.exec("UPDATE sync_relay_share_grants SET status='revoked', revoked_at_ms=3"),
  "restore fence": (f) =>
    f.raw.exec(
      "UPDATE sync_relay_live_documents SET restore_fence_generation=restore_fence_generation+1",
    ),
};

it("reports the durable binding stamped with the captured native coordinate", async () => {
  const f = await setup();
  expect(await f.reports.currentBinding(scope, binding.objectId)).toEqual({
    connection: host,
    binding,
  });
  expect(f.captureNative).toHaveBeenLastCalledWith(binding, f.storage.unavailable);
  const request = new AbortController();
  expect(await f.reports.currentBinding(scope, binding.objectId, request.signal)).toEqual({
    connection: host,
    binding,
  });
  expect(f.captureNative).toHaveBeenLastCalledWith(binding, request.signal);
});

it("refuses a caller scope changed during capture, while tickets keep their own snapshot", async () => {
  const f = await setup();
  const pending = deferred<NamedFrameNativeHost>();
  f.captureNative.mockReturnValueOnce(pending.promise);
  const context = { ...scope };
  const attempt = f.reports.currentBinding(context, binding.objectId);
  context.userId = "other-user";
  pending.resolve(nativeHost());
  expect(await attempt).toBeNull();

  const ticketPending = deferred<NamedFrameNativeHost>();
  f.captureNative.mockReturnValueOnce(ticketPending.promise);
  const ticketContext = { ...scope };
  const minted = f.tickets.mint({ objectId: binding.objectId }, ticketContext);
  ticketContext.userId = "other-user";
  ticketPending.resolve(nativeHost());
  expect(await minted).not.toBeNull();
});

it("refuses a never-provisioned host before native capture while every other authority stays valid", async () => {
  const f = await setup();
  f.raw.exec("DELETE FROM sync_relay_session_host_control");
  expect(f.storage.getLiveHostControl()).toBeNull();
  expect(await f.reports.currentBinding(scope, binding.objectId)).toBeNull();
  expect(await f.tickets.mint({ objectId: binding.objectId }, scope)).toBeNull();
  expect(f.captureNative).not.toHaveBeenCalled();
  expect(f.storage.provisionLiveHostControl({ ...host, updatedAtMs: 3, guard: allow }).ok).toBe(
    true,
  );
  expect(f.storage.registerLiveHost({ ...host, updatedAtMs: 4, guard: allow }).ok).toBe(true);
  expect(await f.reports.currentBinding(scope, binding.objectId)).toEqual({
    connection: host,
    binding,
  });
});

it.each(Object.keys(changedDuringCapture))(
  "rechecks durable standing after capture: %s",
  async (name) => {
    const f = await setup();
    const pending = deferred<NamedFrameNativeHost>();
    f.captureNative.mockReturnValueOnce(pending.promise);
    const attempt = f.reports.currentBinding(scope, binding.objectId);
    changedDuringCapture[name]!(f);
    pending.resolve(nativeHost());
    expect(await attempt).toBeNull();
    expect(f.captureNative).toHaveBeenCalledOnce();
  },
);

it.each<[string, Partial<LiveObjectBinding>]>([["workspace", { workspaceId: "workspace-2" }]])(
  "refuses a native capture for a different %s",
  async (_name, change) => {
    const f = await setup();
    f.captureNative.mockResolvedValueOnce(nativeHost({ binding: { ...binding, ...change } }));
    expect(await f.reports.currentBinding(scope, binding.objectId)).toBeNull();
  },
);

it.each<[string, Partial<LiveHostConnectionCoordinate>]>([["host", { hostId: "other" }]])(
  "refuses a native capture from a different %s",
  async (_name, change) => {
    const f = await setup();
    f.captureNative.mockResolvedValueOnce(nativeHost({ coordinate: { ...host, ...change } }));
    expect(await f.reports.currentBinding(scope, binding.objectId)).toBeNull();
  },
);

it("cancels capture when relay storage retires and refuses the late native host", async () => {
  const state = await fixture();
  try {
    const pending = deferred<NamedFrameNativeHost>();
    let captureSignal: AbortSignal | undefined;
    const reports = createLiveHostReports({
      storage: state.storage,
      captureNative: async (_binding, signal) => {
        captureSignal = signal;
        return pending.promise;
      },
    });
    const attempt = reports.currentBinding(scope, binding.objectId);
    state.storage.close();
    expect(captureSignal?.aborted).toBe(true);
    pending.resolve(nativeHost());
    await expect(attempt).rejects.toThrow();
  } finally {
    state.raw.close();
    await rm(dirname(state.path), { recursive: true, force: true });
  }
});

it("ticket authority narrowed after report collection refuses at commit", async () => {
  const f = await setup();
  const service = createLiveTickets({
    storage: f.storage,
    audience,
    key,
    hostReports: {
      currentBinding: async (context, objectId, signal) => {
        const report = await f.reports.currentBinding(context, objectId, signal);
        expect(report).not.toBeNull();
        f.raw.exec("UPDATE sync_relay_share_grants SET access='view'");
        return report;
      },
    },
  });
  expect(await service.mint({ objectId: binding.objectId }, scope)).toBeNull();
  expect(ticketCount(f)).toEqual({ count: 0 });
});
