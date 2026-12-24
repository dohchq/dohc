import { expect, it } from "vitest";
import { createShareDirectWriteDelivery } from "./ipc/shareDirectWriteDelivery";
import {
  shareDirectWriteDeliveryOperations,
  type ShareDirectWriteDeliveryPayload,
  type ShareDirectWritesPushedEvent,
} from "./ipc/bridgeContract";

const REFUSED = {
  status: "pushed" as const,
  writes: [{ result: "refused" as const, paths: ["tasks/automations.yaml"], reason: "" }],
};
type Input = ShareDirectWriteDeliveryPayload;
type Listen = Extract<Input, { action: "listen" }>;
type Navigation = (details: { isSameDocument: boolean; isMainFrame: boolean }) => void;
type Sender = {
  send(channel: string, event: ShareDirectWritesPushedEvent): void;
  once(event: "destroyed", callback: () => void): void;
  on(event: "did-start-navigation" | "did-navigate", callback: Navigation): void;
};

function harness() {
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
  function windowFor(workspaceId = "a") {
    const events: ShareDirectWritesPushedEvent[] = [];
    let listening!: Listen;
    const sender: Sender = {
      send: (_channel: string, event: ShareDirectWritesPushedEvent) => {
        events.push(event);
      },
      once: () => undefined,
      on: () => undefined,
    };
    const rendererDocumentId = crypto.randomUUID();
    sessions.set(sender, { workspaceId, rendererDocumentId });
    return {
      sender,
      events,
      identity: () => listening,
      listen: () => {
        listening = {
          workspaceId,
          rendererDocumentId,
          subscriptionId: crypto.randomUUID(),
          action: "listen",
          listening: true,
        };
        void operation(sender, listening);
      },
      move: (workspaceId: string, document: string) =>
        sessions.set(sender, { workspaceId, rendererDocumentId: document }),
    };
  }
  const addWindow = (workspaceId = "a") => {
    const window = windowFor(workspaceId);
    windows.push(window);
    return window;
  };
  return { delivery, operation, addWindow };
}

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

it("replays an unacknowledged answer to a replacement renderer document", async () => {
  const f = harness(),
    target = f.addWindow();
  target.listen();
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
