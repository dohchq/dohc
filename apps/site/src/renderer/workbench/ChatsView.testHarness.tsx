import "../../../../desktop/src/testing/legendListMock";
import { render } from "@testing-library/react";
import { vi } from "vitest";
import { ChatsView as ProductionChatsView } from "./ChatsView";
import { ReactionStoreProvider } from "../../../../desktop/src/renderer/workbench/reactionStore";
import { PendingSendsProvider } from "../../../../desktop/src/renderer/workbench/pendingSends";
import { WorkspaceSessionProvider } from "../../../../desktop/src/renderer/workspace/workspaceSession";

// The bridge fixtures and the mock every test here starts from.
export * from "../../../../desktop/src/renderer/workbench/chatBridgeMock.testHarness";

type TestChatsViewProps = Parameters<typeof ProductionChatsView>[0];

// The workspace shell provides the session and the reaction store in production.
export function ChatsView(props: TestChatsViewProps) {
  return (
    <WorkspaceSessionProvider workspaceId={props.workspaceId}>
      <ReactionStoreProvider workspaceId={props.workspaceId}>
        <PendingSendsProvider workspaceId={props.workspaceId}>
          <ProductionChatsView {...props} />
        </PendingSendsProvider>
      </ReactionStoreProvider>
    </WorkspaceSessionProvider>
  );
}

// Chats view: fast, natural chat. The channel composer sends on Enter with
// no title prompt, unread badges derive from the store's read cursors, and
// the Files grouping cross-links to the file rail.

type ExtraProps = Partial<Parameters<typeof ChatsView>[0]>;

export function navigatorView(readRevision: number, extra: ExtraProps = {}) {
  return (
    <ChatsView
      workspaceId="workspace-a"
      onOpenFileChat={vi.fn()}
      onError={vi.fn<TestChatsViewProps["onError"]>()}
      readRevision={readRevision}
      {...extra}
    />
  );
}

export function renderView(
  onOpenFileChat = vi.fn(),
  onError = vi.fn<TestChatsViewProps["onError"]>(),
  extra: ExtraProps = {},
) {
  const view = (props: ExtraProps) => (
    <ChatsView
      workspaceId="workspace-a"
      onOpenFileChat={onOpenFileChat}
      onError={onError}
      {...props}
    />
  );
  const { unmount, rerender } = render(view(extra));
  return { onOpenFileChat, onError, unmount, rerender: (next: ExtraProps) => rerender(view(next)) };
}
