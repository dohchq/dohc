// @vitest-environment jsdom
import { cleanup } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createShareDirectWriteDelivery } from "./ipc/shareDirectWriteDelivery";
import {
  shareDirectWriteDeliveryOperations,
  type DohcDesktopBridge,
  type ShareDirectWriteAnswerDelivery,
  type ShareDirectWriteDeliveryPayload,
  type ShareDirectWritesPushedEvent,
} from "./ipc/bridgeContract";
import { createShareDirectWriteQueue } from "./workspaces/shareDirectWriteQueue";

const REFUSED = {
  status: "pushed" as const,
  writes: [{ result: "refused" as const, paths: ["tasks/automations.yaml"], reason: "" }],
};
type Input = ShareDirectWriteDeliveryPayload;
type Listen = Extract<Input, { action: "listen" }>;
type Callback = (
  event: ShareDirectWritesPushedEvent,
  delivery: ShareDirectWriteAnswerDelivery,
) => void;
type Navigation = (details: { isSameDocument: boolean; isMainFrame: boolean }) => void;
type Sender = {
  send(channel: string, event: ShareDirectWritesPushedEvent): void;
  once(event: "destroyed", callback: () => void): void;
  on(event: "did-start-navigation" | "did-navigate", callback: Navigation): void;
};

function harness(onAcknowledge?: () => void) {
  const order: string[] = [];
  const windows: ReturnType<typeof windowFor>[] = [];
  const sessions = new Map<Sender, { workspaceId: string; rendererDocumentId: string }>();
  const delivery = createShareDirectWriteDelivery<Sender>({
    targets: () => windows.map((window) => window.sender),
    currentSession: (sender) => sessions.get(sender),
    isSharedView: (workspaceId) => workspaceId !== "owner",
  });
  const handlers = new Map<
    string,
    (event: { sender: Sender; trusted: boolean }, payload: unknown) => Promise<unknown>
  >();
  delivery.register<{ sender: Sender; trusted: boolean }, object>({
    handle: (channel, handler) => handlers.set(channel, handler),
    assertTrustedSender: (event) => {
      if (!event.trusted) throw new Error("untrusted");
    },
    withActiveWorkspace: async () => {
      throw new Error("The handler owns admission");
    },
  });
  const operation = (sender: Sender, input: Input, trusted = true) =>
    handlers.get(shareDirectWriteDeliveryOperations.updateShareDirectWriteDelivery.channel)!(
      { sender, trusted },
      input,
    ) as Promise<boolean>;
  const queue = createShareDirectWriteQueue({
    push: async () => ({ status: "pushed", writes: [] }),
    report: delivery.report,
  });
  function windowFor(workspaceId = "a") {
    const events: ShareDirectWritesPushedEvent[] = [];
    let callback: Callback | null = null,
      destroy!: () => void;
    const navigation = new Map<string, Navigation>();
    let listening!: Listen;
    let deferUnsubscribe = false;
    const unsubscriptions: Array<() => Promise<boolean>> = [];
    const sender: Sender = {
      send: (_channel: string, event: ShareDirectWritesPushedEvent) => {
        events.push(event);
        void Promise.resolve().then(() => {
          if (!callback) return;
          const identity = listening;
          const update = (action: "claim" | "acknowledge" | "release") =>
            operation(sender, { ...identity, action, answerId: event.answerId });
          callback(event, {
            claim: () => update("claim"),
            release: () => update("release"),
            acknowledge: async () => {
              order.push("acknowledge");
              onAcknowledge?.();
              return update("acknowledge");
            },
          });
        });
      },
      once: (_event: "destroyed", listener: () => void) => {
        destroy = listener;
      },
      on: (event: "did-start-navigation" | "did-navigate", listener: Navigation) => {
        navigation.set(event, listener);
      },
    };
    const rendererDocumentId = crypto.randomUUID();
    sessions.set(sender, { workspaceId, rendererDocumentId });
    const api = {
      pushShareDirectWrites: ({ workspaceId }: { workspaceId: string }) =>
        queue.pushNow(workspaceId),
      onShareDirectWritesPushed: (listener: Callback, workspaceId: string) => {
        callback = listener;
        const identity: Listen = {
          workspaceId,
          rendererDocumentId,
          subscriptionId: crypto.randomUUID(),
          action: "listen",
          listening: true,
        };
        listening = identity;
        void operation(sender, identity);
        return () => {
          callback = null;
          const unsubscribe = () => operation(sender, { ...identity, listening: false });
          if (deferUnsubscribe) unsubscriptions.push(unsubscribe);
          else void unsubscribe();
        };
      },
    } as unknown as DohcDesktopBridge;
    return {
      sender,
      api,
      events,
      identity: () => listening,
      destroy: () => {
        sessions.delete(sender);
        destroy();
      },
      navigate: (isSameDocument = false, isMainFrame = true, cancelled = false) => {
        const details = { isSameDocument, isMainFrame };
        navigation.get("did-start-navigation")?.(details);
        if (!cancelled && isMainFrame && !isSameDocument) navigation.get("did-navigate")?.(details);
      },
      deferUnsubscribe: () => {
        deferUnsubscribe = true;
      },
      flushUnsubscribe: () => Promise.all(unsubscriptions.splice(0).map((run) => run())),
      move: (workspaceId: string, document: string = rendererDocumentId) =>
        sessions.set(sender, { workspaceId, rendererDocumentId: document }),
    };
  }
  const addWindow = (workspaceId = "a") => {
    const window = windowFor(workspaceId);
    windows.push(window);
    return window;
  };
  return { delivery, operation, queue, addWindow, order };
}
afterEach(() => {
  cleanup();
  delete window.dohcDesktop;
});

it("admits only the session workspace and document, and ignores older cleanup", async () => {
  const f = harness(),
    target = f.addWindow();
  const listener: Listen = {
    workspaceId: "a",
    rendererDocumentId: crypto.randomUUID(),
    subscriptionId: crypto.randomUUID(),
    action: "listen",
    listening: true,
  };
  await expect(f.operation(target.sender, listener, false)).rejects.toThrow("untrusted");
  expect(await f.operation(target.sender, listener)).toBe(false);
  target.move("a", listener.rendererDocumentId);
  expect(await f.operation(target.sender, { ...listener, workspaceId: "b" })).toBe(false);
  expect(await f.operation(target.sender, listener)).toBe(true);
  const replacement = { ...listener, subscriptionId: crypto.randomUUID() };
  expect(await f.operation(target.sender, replacement)).toBe(true);
  expect(await f.operation(target.sender, { ...listener, listening: false })).toBe(false);
  f.delivery.report("a", REFUSED);
  const answerId = target.events[0]!.answerId;
  expect(
    await f.operation(target.sender, { ...replacement, action: "acknowledge", answerId }),
  ).toBe(false);
  target.move("b", listener.rendererDocumentId);
  expect(await f.operation(target.sender, { ...replacement, action: "claim", answerId })).toBe(
    false,
  );
  target.move("owner", listener.rendererDocumentId);
  expect(await f.operation(target.sender, { ...replacement, workspaceId: "owner" })).toBe(false);
});

it("lets only the first claimant show and acknowledge an answer across two windows", async () => {
  const f = harness(),
    a = f.addWindow(),
    b = f.addWindow();
  a.api.onShareDirectWritesPushed(() => {}, "a");
  b.api.onShareDirectWritesPushed(() => {}, "a");
  f.delivery.report("a", REFUSED);
  const answerId = a.events[0]!.answerId;
  const claims = await Promise.all(
    [a, b].map((target) =>
      f.operation(target.sender, { ...target.identity(), action: "claim", answerId }),
    ),
  );
  expect(claims).toEqual([true, false]);
  expect(await f.operation(b.sender, { ...b.identity(), action: "acknowledge", answerId })).toBe(
    false,
  );
  expect(await f.operation(a.sender, { ...a.identity(), action: "acknowledge", answerId })).toBe(
    true,
  );
  expect(await f.operation(a.sender, { ...a.identity(), action: "acknowledge", answerId })).toBe(
    false,
  );
  const events = a.events.length + b.events.length;
  a.api.onShareDirectWritesPushed(() => {}, "a");
  b.api.onShareDirectWritesPushed(() => {}, "a");
  expect(a.events.length + b.events.length).toBe(events);
});

it("releases an unshown claim on window destruction and retains at most eight answers", async () => {
  const f = harness(),
    a = f.addWindow(),
    b = f.addWindow();
  for (let row = 0; row < 10; row++) f.delivery.report("a", REFUSED);
  a.api.onShareDirectWritesPushed(() => {}, "a");
  expect(a.events).toHaveLength(8);
  const answerId = a.events[0]!.answerId;
  expect(await f.operation(a.sender, { ...a.identity(), action: "claim", answerId })).toBe(true);
  a.destroy();
  b.api.onShareDirectWritesPushed(() => {}, "a");
  expect(b.events).toHaveLength(8);
  expect(await f.operation(b.sender, { ...b.identity(), action: "claim", answerId })).toBe(true);
});

it("replays an unacknowledged answer to a replacement renderer document", async () => {
  const f = harness(),
    target = f.addWindow();
  target.api.onShareDirectWritesPushed(() => {}, "a");
  f.delivery.report("a", REFUSED);
  const old = target.identity(),
    answerId = target.events[0]!.answerId;
  target.move("a", crypto.randomUUID());
  const replacement = {
    ...old,
    rendererDocumentId: crypto.randomUUID(),
    subscriptionId: crypto.randomUUID(),
  };
  target.move("a", replacement.rendererDocumentId);
  expect(await f.operation(target.sender, { ...old, action: "claim", answerId })).toBe(false);
  expect(await f.operation(target.sender, replacement)).toBe(true);
  expect(target.events).toHaveLength(2);
  expect(target.events[1]!.answerId).toBe(answerId);
});
