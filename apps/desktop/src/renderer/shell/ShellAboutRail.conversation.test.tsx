// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessAnswer } from "@dohc/workspace-contracts/access";
import type { ChatLinksPage } from "@dohc/workspace-contracts/chat-links";
import { DEFAULT_USER_SETTINGS } from "../../settings/userSettings";
import { publishAboutConversation, type AboutConversation } from "../workbench/aboutConversation";
import { setChosenColors } from "../workbench/chosenColors";
import { ReactionStoreProvider } from "../workbench/reactionStore";
import { PendingSendsProvider } from "../workbench/pendingSends";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { chatTabPath, defaultWorkbenchState } from "../workbench/workbenchState";
import { ShellAboutRail } from "./ShellAboutRail";

const bridgeMock = {
  getObjectAccess: vi.fn<(input: { workspaceId: string; ref: unknown }) => Promise<AccessAnswer>>(),
  requestAccessRefresh: vi.fn(async () => undefined),
  listFileChats: vi.fn(),
  listChatMessages: vi.fn(),
  listChatReactions: vi.fn(),
  markChatThreadRead: vi.fn(),
  listEngineMoments: vi.fn(),
  linksIn: vi.fn(async () => null),
  chatFileMentionsPage: vi.fn(async () => null),
  onWorkspaceActivity: vi.fn(() => () => undefined),
  cloudStatus: vi.fn(async () => ({ connected: false, settled: true })),
  onCloudSessionChanged: vi.fn(() => () => undefined),
  chatLinks:
    vi.fn<
      (input: {
        workspaceId: string;
        channelWireId: string;
        cursor?: string;
      }) => Promise<ChatLinksPage>
    >(),
};
const notices = { report: vi.fn(), clear: vi.fn() };
const accessContext = {
  facts: {
    cloud: { connected: true, workspaceSynced: true, workspaceSyncConnected: true },
    shareView: false,
  },
  openSyncSettings: () => undefined,
  connect: () => undefined,
} as const;

const GENERAL = chatTabPath({ kind: "channel", id: "general" });

const conversation = (overrides: Partial<AboutConversation>): AboutConversation => ({
  kind: "group",
  name: "general",
  channelWireId: "wire-general",
  received: false,
  present: [],
  ...overrides,
});

type Page = NonNullable<ChatLinksPage>;
type Mention = Page["entries"][number];
function linksPage(entries: Mention[], overrides: Partial<Page> = {}): Page {
  return {
    versionId: "main",
    subject: { channelWireId: "wire-general" },
    entries,
    unchecked: [],
    complete: true,
    indexBuilding: false,
    mountsCovered: true,
    sharedChannelRowsUncovered: 0,
    nextCursor: null,
    ...overrides,
  };
}

const withdrawals: Array<() => void> = [];
function publish(workspaceId: string, tabPath: string, entry: AboutConversation | "none") {
  let withdraw = () => {};
  act(() => {
    withdraw = publishAboutConversation(workspaceId, tabPath, entry);
  });
  withdrawals.push(withdraw);
  return withdraw;
}

// The workspace shell provides the session and reaction stores in production.
function Rail(props: Partial<ComponentProps<typeof ShellAboutRail>>) {
  const workspaceId = props.workspaceId ?? "workspace-a";
  return (
    <WorkspaceSessionProvider workspaceId={workspaceId}>
      <ReactionStoreProvider workspaceId={workspaceId}>
        <PendingSendsProvider workspaceId={workspaceId}>
          <ShellAboutRail
            wb={defaultWorkbenchState()}
            mutateWb={() => undefined}
            captureAvailable
            captureDecided
            focusedTabPath={GENERAL}
            syncStatus={null}
            workspaceId="workspace-a"
            activeDocumentPath={null}
            aboutTabOpen={false}
            shareView={null}
            searchChatTarget={null}
            onSearchHitRead={() => undefined}
            onSearchHitClosed={() => undefined}
            openPathWithHeading={() => undefined}
            onChatsThreadRead={() => undefined}
            reportFailureMessage={() => undefined}
            historyRevision={0}
            openMoment={() => undefined}
            openHistory={() => undefined}
            linksRevision={0}
            openPathAtLine={() => undefined}
            openChatMention={() => undefined}
            aboutNotices={notices}
            accessContext={accessContext}
            {...props}
          />
        </PendingSendsProvider>
      </ReactionStoreProvider>
    </WorkspaceSessionProvider>
  );
}

beforeEach(() => {
  for (const mock of [...Object.values(bridgeMock), notices.report, notices.clear])
    mock.mockReset();
  bridgeMock.requestAccessRefresh.mockResolvedValue(undefined);
  bridgeMock.cloudStatus.mockResolvedValue({ connected: false, settled: true });
  bridgeMock.onCloudSessionChanged.mockReturnValue(() => undefined);
  bridgeMock.chatLinks.mockResolvedValue(linksPage([]));
  vi.stubGlobal("dohcDesktop", bridgeMock);
});

afterEach(() => {
  act(() => {
    for (const withdraw of withdrawals.splice(0)) withdraw();
    setChosenColors(DEFAULT_USER_SETTINGS);
  });
  cleanup();
  vi.unstubAllGlobals();
});

describe("About for an open conversation", () => {
  it("never shows another workspace's conversation under the same tab", async () => {
    const forA = publish("workspace-a", GENERAL, conversation({ name: "a-general" }));
    publish("workspace-b", GENERAL, conversation({ name: "b-general" }));
    const { rerender } = render(<Rail />);
    // The panel has loaded, so what follows cannot pass on its fallback.
    expect((await screen.findByTestId("about-header")).textContent).toBe("a-general");
    rerender(<Rail workspaceId="workspace-b" />);
    expect(screen.getByTestId("about-header").textContent).toBe("b-general");

    act(() => forA());
    rerender(<Rail workspaceId="workspace-a" />);
    expect(screen.getByText("Loading About…")).toBeTruthy();
    expect(screen.queryByTestId("about-header")).toBeNull();
    expect(screen.queryByText("b-general")).toBeNull();
  });
});
