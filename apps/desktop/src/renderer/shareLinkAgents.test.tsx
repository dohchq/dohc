// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useMemo } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../testing/deferred";
import type { ListRelayShareLinkAgentsResult, RelayShareLinkAgent } from "../ipc/bridgeContract";
import {
  useDisconnectedLinkAgents,
  type DisconnectedLinkAgent,
  type ShareRemovalFailure,
  type ShareRemovalNotices,
} from "./shell/useShareRemovalNotices";
import { LinkAgentsList, useLinkAgentDisconnects } from "./shareLinkAgents";

const api = vi.hoisted(() => ({
  listRelayShareLinkAgents: vi.fn<(input: unknown) => Promise<ListRelayShareLinkAgentsResult>>(),
  disconnectRelayShareLinkAgent: vi.fn<(input: unknown) => Promise<{ connectionId: string }>>(),
}));
vi.mock("./bridge", () => ({ bridge: () => api }));
const AT_MS = Date.UTC(2026, 10, 9, 10, 30);
const LINK = { workspaceId: "ws-1", shareId: "share-1", grantId: "grant-1" };

function agent(connectionId: string): RelayShareLinkAgent {
  return {
    connectionId,
    reportedName: `Agent ${connectionId}`,
    connectedAtMs: AT_MS,
    lastActionAtMs: AT_MS + 1_000,
  };
}

function page(agents: RelayShareLinkAgent[]): ListRelayShareLinkAgentsResult {
  return { agents, nextCursor: null };
}

const shell = {
  failed: vi.fn<(failure: ShareRemovalFailure) => void>(),
  agentDisconnected: vi.fn<(agent: DisconnectedLinkAgent) => void>(),
};

function Dialog(props: { notices: ShareRemovalNotices; disconnected: ReadonlySet<string> }) {
  const disconnects = useLinkAgentDisconnects(props.notices, props.disconnected);
  return <LinkAgentsList {...LINK} revision={1} disconnects={disconnects} />;
}

function Shell() {
  const [disconnected, agentDisconnected] = useDisconnectedLinkAgents();
  const notices = useMemo<ShareRemovalNotices>(
    () => ({
      removed: () => null,
      failed: (failure) => shell.failed(failure),
      agentDisconnected: (gone) => {
        shell.agentDisconnected(gone);
        agentDisconnected(gone);
      },
    }),
    [agentDisconnected],
  );
  return <Dialog notices={notices} disconnected={disconnected} />;
}

beforeEach(() => {
  vi.resetAllMocks();
  api.listRelayShareLinkAgents.mockResolvedValue(page([]));
  api.disconnectRelayShareLinkAgent.mockImplementation(async (input) => ({
    connectionId: (input as { connectionId: string }).connectionId,
  }));
});

afterEach(() => cleanup());

describe("LinkAgentsList", () => {
  it("disables Disconnect while it runs, then takes the agent off and tells the shell", async () => {
    api.listRelayShareLinkAgents.mockResolvedValue(page([agent("c1"), agent("c2")]));
    const pending = deferred<{ connectionId: string }>();
    api.disconnectRelayShareLinkAgent.mockReturnValueOnce(pending.promise);
    const user = userEvent.setup();
    render(<Shell />);
    const button = await screen.findByTestId("share-link-agent-disconnect-c1");
    await user.click(button);
    expect(button.textContent).toBe("Disconnecting…");
    expect(button.hasAttribute("disabled")).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByTestId("share-link-agent-disconnect-c2").hasAttribute("disabled")).toBe(
      false,
    );
    await act(async () => pending.resolve({ connectionId: "c1" }));
    await waitFor(() => expect(screen.queryByTestId("share-link-agent-c1")).toBeNull());
    expect(screen.getByTestId("share-link-agent-c2")).toBeTruthy();
    expect(shell.agentDisconnected).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-1",
      grantId: "grant-1",
      connectionId: "c1",
    });
    expect(shell.failed).not.toHaveBeenCalled();
  });
});
