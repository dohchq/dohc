import { afterEach, expect, it, vi } from "vitest";
import type { LiveObjectBinding } from "@dohc/live-session-contract/live-object-binding";
import { createLiveHostReports } from "./namedLiveHostReports.js";
import { createNamedFrameChanges, type NamedFrameNativeHost } from "./namedLiveFrameHost.js";
import { binding, fixture, host, scope } from "./liveTickets.test-helper.js";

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
  change: Partial<Pick<NamedFrameNativeHost, "binding">> = {},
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
