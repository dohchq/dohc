import { forgettableWorkspace } from "../testing/forgettableWorkspace";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createShareDirectWriteDelivery } from "../ipc/shareDirectWriteDelivery";
import type { RegistryEntry } from "../workspaces/registryStore";
import { currentWindowSession, windowShowsWorkspace } from "./workspaceWindowReuse";

function renderer(id: number) {
  let destroyed = false;
  const sent: unknown[] = [];
  return {
    id,
    sent,
    isDestroyed: () => destroyed,
    once: () => undefined,
    on: () => undefined,
    send: (_channel: string, event: unknown) => {
      sent.push(event);
    },
    destroy: () => {
      destroyed = true;
    },
  };
}

const shared = {
  shareId: "share",
  granterEmail: null,
  genericChatWritable: false,
  grantedSelector: { paths: ["docs"], versionId: null, access: "view" as const },
};

// One workspace, its window, and Forget. Open folder on the same folder
// registers its workspace again under the same id.
async function shownWorkspace(shareView: typeof shared | null) {
  const workspace: RegistryEntry = {
    workspaceId: "workspace",
    rootPath: "root",
    kind: "personal",
    mode: "local-first",
    ...(shareView ? { shareView } : {}),
  };
  const fixture = forgettableWorkspace<ReturnType<typeof renderer>>(workspace);
  const view = renderer(1);
  await fixture.sessions.open(view, fixture.register(), "document-1");
  return { ...fixture, workspace, view };
}

it.each([{ kind: "a share view", shareView: shared }])(
  "doesn't count a window left from before Forget as showing $kind after it opens again",
  async ({ shareView }) => {
    const { workspace, authorities, sessions, view, register, forget, isRegistered } =
      await shownWorkspace(shareView);
    const shows = () =>
      windowShowsWorkspace(sessions.current(view), workspace.workspaceId, authorities);
    expect(shows()).toBe(true);

    await forget();
    expect(isRegistered()).toBe(false);
    expect(sessions.current(view)?.workspaceId).toBe(workspace.workspaceId);

    const binding = register();
    expect(shows()).toBe(false);

    // The folder opens in a new window. Only that window shows the workspace,
    // so an action there that needs the workspace's only window isn't refused.
    const reopened = renderer(2);
    await sessions.open(reopened, binding, "document-2");
    expect(
      [view, reopened].filter((window) =>
        windowShowsWorkspace(sessions.current(window), workspace.workspaceId, authorities),
      ),
    ).toEqual([reopened]);
  },
);

it("offers a change that couldn't be saved to the reopened share's window, not the one left from before Forget", async () => {
  const { workspace, authorities, sessions, view, register, forget } = await shownWorkspace(shared);
  const reopened = renderer(2);
  const delivery = createShareDirectWriteDelivery({
    targets: () => [view, reopened],
    currentSession: (sender) => currentWindowSession(sessions.current(sender), authorities),
    isSharedView: () => true,
  });
  const listener = (rendererDocumentId: string) => ({
    workspaceId: workspace.workspaceId,
    rendererDocumentId,
    subscriptionId: randomUUID(),
  });
  const old = listener("document-1");
  expect(delivery.update(view, { action: "listen", listening: true, ...old })).toBe(true);

  await forget();
  await sessions.open(reopened, register(), "document-2");
  const current = listener("document-2");
  expect(delivery.update(reopened, { action: "listen", listening: true, ...current })).toBe(true);
  delivery.report(workspace.workspaceId, { status: "unavailable" });

  expect(view.sent).toEqual([]);
  const answerId = (reopened.sent[0] as { answerId: string }).answerId;
  expect(delivery.update(view, { action: "claim", answerId, ...old })).toBe(false);
  expect(delivery.update(reopened, { action: "claim", answerId, ...current })).toBe(true);
});
