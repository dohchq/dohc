// @vitest-environment jsdom
import { useMemo } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildChatCollaboration,
  type ChatPresenceCollaboration,
} from "../../../../desktop/src/renderer/collab/chatCollaboration";
import { PresenceFaces } from "../../../../desktop/src/renderer/collab/PresenceIndicators";
import { usePresence } from "./usePresence";

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  });
}

// ---------------------------------------------------------------------------
// Workspace-switch no-repaint invariant (AGENTS.md, non-negotiable): a slow
// presence response for workspace A must never repaint workspace B after a
// switch. Driven end-to-end through the IPC transport: rebuilding the
// collaboration per workspace tears the old transport down (abort → cancel),
// and a late-resolving poll for A is dropped.
// ---------------------------------------------------------------------------

const bridgeMock = {
  presencePublish: vi.fn(),
  presencePoll: vi.fn(),
  presenceCancel: vi.fn(),
};

interface PollControl {
  scope: { kind: string; workspaceId?: string; shareId?: string };
  topic: string;
  resolve: (result: unknown) => void;
}
const pollControls = new Map<string, PollControl>();
const cancelledPollIds: string[] = [];

beforeEach(() => {
  pollControls.clear();
  cancelledPollIds.length = 0;
  bridgeMock.presencePublish
    .mockReset()
    .mockResolvedValue({ ok: true, snapshot: { version: 0, peers: [] } });
  bridgeMock.presencePoll.mockReset().mockImplementation(
    (payload: { scope: PollControl["scope"]; topic: string; pollId: string }) =>
      new Promise((resolve) => {
        pollControls.set(payload.pollId, {
          scope: payload.scope,
          topic: payload.topic,
          resolve,
        });
      }),
  );
  bridgeMock.presenceCancel
    .mockReset()
    .mockImplementation(async ({ pollId }: { pollId: string }) => {
      cancelledPollIds.push(pollId);
      return undefined;
    });
  vi.stubGlobal("dohcDesktop", bridgeMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function Harness(props: {
  collaboration: ChatPresenceCollaboration | null;
  topic: string;
  workspaceId: string;
}) {
  // Mirror ChatsView: the workspace scope is resolved through the factory at
  // call time and memoized per (collaboration, workspaceId), so a switch tears
  // the old transport down.
  const transport = useMemo(
    () =>
      props.collaboration?.transportForScope({
        kind: "workspace",
        workspaceId: props.workspaceId,
      }) ?? null,
    [props.collaboration, props.workspaceId],
  );
  const { others } = usePresence({
    enabled: props.collaboration !== null,
    transport,
    topic: props.topic,
    clientId: props.collaboration?.clientId ?? "",
    displayName: props.collaboration?.displayName ?? "",
  });
  return (
    <div>
      <PresenceFaces others={others} />
      <span data-testid="count">{others.length}</span>
    </div>
  );
}

function pollIdForWorkspace(workspaceId: string): string {
  for (const [pollId, control] of pollControls) {
    if (control.scope.workspaceId === workspaceId) return pollId;
  }
  throw new Error(`no poll registered for ${workspaceId}`);
}

describe("workspace-switch no-repaint (through the IPC transport)", () => {
  it("aborts the old workspace's poll and drops its late response after a switch", async () => {
    const collabA = buildChatCollaboration({
      connected: true,
      relayUrl: "https://relay.example",
      email: "a@x.com",
      workspaceId: "ws-a",
      clientId: "me",
    });
    const view = render(
      <Harness collaboration={collabA} topic="chat:channel:1" workspaceId="ws-a" />,
    );
    await flush();
    const pollIdA = pollIdForWorkspace("ws-a");

    const collabB = buildChatCollaboration({
      connected: true,
      relayUrl: "https://relay.example",
      email: "a@x.com",
      workspaceId: "ws-b",
      clientId: "me",
    });
    view.rerender(<Harness collaboration={collabB} topic="chat:channel:1" workspaceId="ws-b" />);
    await flush();

    expect(cancelledPollIds).toContain(pollIdA);
    const pollIdB = pollIdForWorkspace("ws-b");
    expect(pollIdB).not.toBe(pollIdA);

    act(() => {
      pollControls.get(pollIdA)?.resolve({
        ok: true,
        snapshot: {
          version: 1,
          peers: [
            {
              faceToken: "ghost",
              sessionToken: "cg",
              isSelf: false,
              displayName: "Ghost",
              paletteSlot: 0,
              state: { displayName: "Ghost" },
              updatedAtMs: 0,
            },
          ],
        },
      });
    });
    await flush();
    expect(screen.queryByLabelText("Ghost is here")).toBeNull();
    expect(screen.getByTestId("count").textContent).toBe("0");

    act(() => {
      pollControls.get(pollIdB)?.resolve({
        ok: true,
        snapshot: {
          version: 1,
          peers: [
            {
              faceToken: "me",
              sessionToken: "me",
              isSelf: true,
              displayName: "a@x.com",
              paletteSlot: 0,
              state: { displayName: "a@x.com" },
              updatedAtMs: 0,
            },
            {
              faceToken: "bob",
              sessionToken: "cb",
              isSelf: false,
              displayName: "Bob",
              paletteSlot: 0,
              state: { displayName: "Bob" },
              updatedAtMs: 0,
            },
          ],
        },
      });
    });
    await flush();
    expect(screen.getByLabelText("Bob is here")).toBeTruthy();
    expect(screen.getByTestId("count").textContent).toBe("1"); // self filtered out
  });
});
