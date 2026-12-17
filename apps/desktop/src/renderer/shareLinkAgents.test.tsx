// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useMemo } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

function agent(
  connectionId: string,
  reportedName: string | null = `Agent ${connectionId}`,
): RelayShareLinkAgent {
  return { connectionId, reportedName, connectedAtMs: AT_MS, lastActionAtMs: AT_MS + 1_000 };
}

function page(
  agents: RelayShareLinkAgent[],
  nextCursor: string | null = null,
): ListRelayShareLinkAgentsResult {
  return { agents, nextCursor };
}

function controllable<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

const shell = {
  failed: vi.fn<(failure: ShareRemovalFailure) => void>(),
  agentDisconnected: vi.fn<(agent: DisconnectedLinkAgent) => void>(),
};

type View = {
  open: boolean;
  dialog: number;
  listShown: boolean;
  revision: number;
};

function Dialog(props: {
  notices: ShareRemovalNotices;
  disconnected: ReadonlySet<string>;
  listShown: boolean;
  revision: number;
}) {
  const disconnects = useLinkAgentDisconnects(props.notices, props.disconnected);
  return props.listShown ? (
    <LinkAgentsList {...LINK} revision={props.revision} disconnects={disconnects} />
  ) : null;
}

function Shell(props: View) {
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
  return props.open ? (
    <Dialog
      key={props.dialog}
      notices={notices}
      disconnected={disconnected}
      listShown={props.listShown}
      revision={props.revision}
    />
  ) : null;
}

function renderList(revision = 1) {
  let view: View = { open: true, dialog: 1, listShown: true, revision };
  const rendered = render(<Shell {...view} />);
  const set = (change: Partial<View>) => {
    view = { ...view, ...change };
    rendered.rerender(<Shell {...view} />);
  };
  return { set, rerender: (next: number) => set({ revision: next }), unmount: rendered.unmount };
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
    const pending = controllable<{ connectionId: string }>();
    api.disconnectRelayShareLinkAgent.mockReturnValueOnce(pending.promise);
    const user = userEvent.setup();
    renderList();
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

  it("does not bring back an agent a read listed before its Disconnect finished", async () => {
    api.listRelayShareLinkAgents.mockResolvedValueOnce(page([agent("c1"), agent("c2")]));
    const user = userEvent.setup();
    const { rerender } = renderList(1);
    await user.click(await screen.findByTestId("share-link-agent-disconnect-c1"));
    await waitFor(() => expect(screen.queryByTestId("share-link-agent-c1")).toBeNull());
    api.listRelayShareLinkAgents.mockResolvedValueOnce(page([agent("c1"), agent("c2")]));
    rerender(2);
    await waitFor(() => expect(api.listRelayShareLinkAgents).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(screen.queryByTestId("share-link-agent-c1")).toBeNull();
    expect(screen.getByTestId("share-link-agent-c2")).toBeTruthy();
  });
});
