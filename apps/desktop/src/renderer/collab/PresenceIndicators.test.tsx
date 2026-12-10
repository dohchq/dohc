// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { NoteFaces } from "./PresenceIndicators";
import type { PresencePeer, PresenceTransport } from "./presenceChannel";
afterEach(cleanup);

it("shows a note's collaborators while editing, and drops them when editing stops", async () => {
  const bob: PresencePeer = {
    faceToken: "bob",
    sessionToken: "bob-1",
    isSelf: false,
    displayName: "Bob",
    paletteSlot: 1,
    state: null,
    updatedAtMs: 0,
  };
  const transport: PresenceTransport = {
    publish: vi.fn(async () => ({ version: 1, peers: [bob] })),
    leave: vi.fn(async () => {}),
    poll: ({ signal }) =>
      new Promise((resolve) =>
        signal.addEventListener("abort", () => resolve({ version: 1, peers: [] }), {
          once: true,
        }),
      ),
  };
  const factory = { transportForScope: () => transport, clientId: "me", displayName: "Me" };
  const doc = new Y.Doc();
  const faces = (enabled: boolean) => (
    <NoteFaces
      doc={doc}
      factory={factory}
      workspaceId="workspace-1"
      versionId="version-1"
      objectId="object-1"
      enabled={enabled}
    />
  );
  const { rerender } = render(faces(true));
  expect(await screen.findByLabelText("Bob is here")).toBeTruthy();
  rerender(faces(false));
  expect(screen.queryByLabelText("Bob is here")).toBeNull();
  await waitFor(() => expect(transport.leave).toHaveBeenCalledTimes(1));
  doc.destroy();
});
