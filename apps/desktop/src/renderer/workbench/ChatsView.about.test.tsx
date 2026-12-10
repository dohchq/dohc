// @vitest-environment jsdom
import { act, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useAboutConversation } from "./aboutConversation";
import type { ChatPresenceCollaboration } from "./ChatsView";
import { chatTabPath } from "./workbenchState";
import { ChatsView } from "./ChatsView.testHarness";
import type { DesktopUserSettings } from "../../settings/userSettings";

function AboutProbe(props: { workspaceId: string; tabPath: string }) {
  const entry = useAboutConversation(props.workspaceId, props.tabPath);
  return (
    <output data-testid={`about-probe-${props.workspaceId}`}>
      {entry === undefined ? "loading" : JSON.stringify(entry)}
    </output>
  );
}

function renderTab(
  tabPath: string,
  options: {
    workspaceId?: string;
    collaboration?: ChatPresenceCollaboration;
    userSettings?: DesktopUserSettings;
  } = {},
) {
  return render(
    <>
      <ChatsView
        workspaceId={options.workspaceId ?? "workspace-a"}
        onOpenFileChat={vi.fn()}
        onError={vi.fn()}
        variant="page"
        editorTabPath={tabPath}
        collaboration={options.collaboration ?? null}
        userSettings={options.userSettings}
      />
      <AboutProbe workspaceId="workspace-a" tabPath={tabPath} />
      <AboutProbe workspaceId="workspace-b" tabPath={tabPath} />
    </>,
  );
}

const probe = (workspaceId = "workspace-a") =>
  screen.getByTestId(`about-probe-${workspaceId}`).textContent;
const published = (workspaceId = "workspace-a") => JSON.parse(probe(workspaceId) ?? "") as unknown;

describe("a conversation tab tells About what it shows", () => {
  it("publishes under its own workspace only, and withdraws when it unmounts", async () => {
    const tabPath = chatTabPath({ kind: "channel", id: "channel-1" });
    const view = renderTab(tabPath, { workspaceId: "workspace-b" });
    await waitFor(() =>
      expect(published("workspace-b")).toMatchObject({ kind: "group", name: "general" }),
    );
    expect(probe("workspace-a")).toBe("loading");

    view.unmount();
    render(<AboutProbe workspaceId="workspace-b" tabPath={tabPath} />);
    await act(async () => undefined);
    expect(probe("workspace-b")).toBe("loading");
  });
});
