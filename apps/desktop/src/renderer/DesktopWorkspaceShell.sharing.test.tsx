// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import "./CollectionPage";
import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { Workspace } from "./DesktopWorkspaceShell";
import {
  STORED_STATE,
  storedStateWithTabs,
  renderShell,
  SHARE_VIEW,
  makeShareBridge,
  settleShareView,
} from "./DesktopWorkspaceShell.testHarness";

describe("shared view editing", () => {
  async function editToggleDisabled(
    shareView: NonNullable<Workspace["shareView"]>,
  ): Promise<boolean> {
    const bridge = makeShareBridge(Promise.resolve(storedStateWithTabs(["a.md"])));
    renderShell(bridge, { ...SHARE_VIEW, shareView });
    const toggle = await screen.findByTestId("markdown-edit-toggle");
    // The toggle mounts disabled while the file is still opening, a moment
    // `findByTestId` does not wait out. Wait for the open to settle before
    // reading `disabled` (the read-only cases below can't tell the
    // difference either way).
    await waitFor(() => expect(screen.queryByTestId("markdown-open-state")).toBeNull());
    return toggle.hasAttribute("disabled") || toggle.getAttribute("aria-disabled") === "true";
  }

  it("keeps the editor read-only for a damaged marker that still names edit", async () => {
    expect(
      await editToggleDisabled({
        shareId: "share-1",
        granterEmail: "sam@dohc.test",
        access: "edit",
        damaged: true,
      }),
      "dropping the damaged test acts on a level dohc could not read",
    ).toBe(true);
  });
});

describe("shared view with an unreadable grant", () => {
  const damaged = {
    ...SHARE_VIEW,
    shareView: {
      shareId: "share-1",
      recipientUserId: "recipient",
      granterEmail: "sam@dohc.test",
      damaged: true as const,
    },
  };

  it("opens chat read-only, because an unreadable grant grants no writes", async () => {
    const bridge = makeShareBridge(Promise.resolve(STORED_STATE));
    renderShell(bridge, damaged);

    await settleShareView();
    await screen.findByTestId("about-rail");
    expect(
      (await screen.findByTestId("linked-chat-readonly-note")).textContent,
      "an unreadable level must not open the composer",
    ).toBe("Chats are read-only in this shared view.");
    expect(bridge.listChatChannels).not.toHaveBeenCalled();
  });
});
