// @vitest-environment jsdom
import "../../testing/legendListMock";
// Collection dependencies read these observers during module evaluation.
// Preload them before tests so an unfinished import cannot clean up a later test's globals.
vi.hoisted(() => {
  class ObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords(): never[] {
      return [];
    }
  }
  Object.assign(globalThis, { ResizeObserver: ObserverStub, IntersectionObserver: ObserverStub });
});
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { DohcDesktopBridge } from "../../ipc/bridgeContract";
import {
  WORKSPACE,
  STORED_STATE,
  makeBridge,
  renderShell,
} from "../DesktopWorkspaceShell.testHarness";

describe("About rail (right side)", () => {
  it("opens a chat that links to the file at its message, in the thread About had open", async () => {
    const bridge = Object.assign(makeBridge(Promise.resolve(STORED_STATE)), {
      listChatMessages: vi.fn<DohcDesktopBridge["listChatMessages"]>(),
      listChatReactions: vi.fn<DohcDesktopBridge["listChatReactions"]>(async () => ({
        reactions: [],
        viewerAuthorId: "Reader",
      })),
      markChatThreadRead: vi.fn<DohcDesktopBridge["markChatThreadRead"]>(async () => ({
        lastReadSequence: 300,
        revision: 1,
      })),
      chatFileMentionsPage: vi.fn<DohcDesktopBridge["chatFileMentionsPage"]>(),
    });
    const thread = {
      id: "file-thread",
      title: "Long file conversation",
      createdAtMs: 1,
      updatedAtMs: 1,
    };
    const messages = Array.from({ length: 300 }, (_, index) => ({
      id: `file-message-${index}`,
      threadId: thread.id,
      presentation: { group: "fixture", hue: null, self: false },
      authorKind: "human" as const,
      authorDisplayName: "Reader",
      body: `File message ${index}`,
      createdAtMs: index + 1,
    }));
    bridge.listFileChats.mockResolvedValue({ fileObjectId: "object-b", threads: [thread] });
    vi.mocked(bridge.listChatMessages).mockResolvedValue({ messages });
    bridge.chatFileMentionsPage.mockResolvedValue({
      versionId: "main",
      subject: null,
      unchecked: [],
      complete: true,
      indexBuilding: false,
      mountsCovered: true,
      sharedChannelRowsUncovered: 0,
      nextCursor: null,
      entries: [
        {
          thread,
          message: {
            id: messages[0]!.id,
            preview: messages[0]!.body,
            authorDisplayName: "Reader",
            createdAtMs: 1,
          },
          attachment: {
            attachmentId: "file-attachment",
            threadId: thread.id,
            messageId: messages[0]!.id,
            targetKind: "file",
            objectId: "object-b",
            pathHint: "b.md",
            createdAtMs: 1,
          },
        },
      ],
    });
    const scrolled: Array<string | null> = [];
    vi.mocked(Element.prototype.scrollIntoView).mockImplementation(function (this: Element) {
      scrolled.push(this.getAttribute("data-message-id"));
    });
    const user = userEvent.setup();
    renderShell(bridge);
    await user.click(await screen.findByTestId("linked-chat-open"));
    await within(await screen.findByTestId("linked-chat-thread")).findByText("File message 299");
    await waitFor(() => expect(scrolled).toContain("file-message-299"));
    scrolled.length = 0;
    await user.click(screen.getByTestId("linked-chat-back"));
    const links = await screen.findByTestId("about-links");
    await user.click(await within(links).findByTestId("chat-file-mention"));
    await waitFor(() => expect(scrolled).toContain("file-message-0"));
    expect(screen.getByTestId("tab-b.md").dataset.active).toBe("true");
    expect(bridge.chatFileMentionsPage).toHaveBeenCalledWith({
      workspaceId: WORKSPACE.workspaceId,
      subject: { path: "b.md" },
    });
  });
});
