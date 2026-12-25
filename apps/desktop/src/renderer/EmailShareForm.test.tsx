// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmailShareForm } from "./EmailShareForm";
import { WorkspaceSessionProvider } from "./workspace/workspaceSession";

const SHARE_CODE = "dohc-share:share-1:http://relay.test";
const CANVAS_ADDRESS = "https://share.dohc.test/s/canvas/share-1";

const bridgeMock = {
  automationShareImpact: vi.fn(),
  createRelayShare: vi.fn(),
};

vi.mock("./bridge", () => ({
  bridge: () => bridgeMock,
}));

beforeEach(() => {
  vi.resetAllMocks();
  bridgeMock.createRelayShare.mockResolvedValue({
    shareId: "share-1",
    grantId: "grant-1",
    shareCode: SHARE_CODE,
    recipientEmail: "friend@dohc.test",
    invitationEmail: "unavailable",
  });
  bridgeMock.automationShareImpact.mockResolvedValue({ stops: [] });
});

afterEach(() => {
  cleanup();
});

async function chooseAccess(user: ReturnType<typeof userEvent.setup>, level: "view" | "edit") {
  await user.click(screen.getByTestId("share-access"));
  await user.click(await screen.findByTestId(`share-access-${level}`));
}

const spend = {
  automationId: "collection:Trip#spend",
  automationName: "Spend",
  collectionPath: "Trip",
  target: "Budget",
  action: "change" as const,
};

describe("automation steps a share would stop", () => {
  it("says so in one sentence before an Edit share, and makes the share on the second Invite", async () => {
    const user = userEvent.setup();
    bridgeMock.automationShareImpact.mockResolvedValue({ stops: [spend] });
    render(<EmailShareForm workspaceId="ws-1" target={{ kind: "paths", paths: ["Trip"] }} />);
    await user.type(screen.getByTestId("share-email"), "ana@dohc.test");
    await chooseAccess(user, "edit");
    await user.click(screen.getByTestId("share-create"));

    expect(bridgeMock.automationShareImpact).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      recipientEmail: "ana@dohc.test",
      paths: ["Trip"],
      access: "edit",
    });
    expect(bridgeMock.createRelayShare).not.toHaveBeenCalled();
    expect(screen.getByTestId("share-automation-warning").textContent).toBe(
      'This share stops the automation "Spend" in Trip because ana@dohc.test cannot edit Budget.',
    );
    expect(screen.getByTestId("share-create").textContent).toBe("Invite anyway");

    await chooseAccess(user, "view");
    expect(screen.queryByTestId("share-automation-warning")).toBeNull();
    await chooseAccess(user, "edit");
    await user.click(screen.getByTestId("share-create"));
    expect(bridgeMock.createRelayShare).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      recipientEmail: "ana@dohc.test",
      access: "edit",
      paths: ["Trip"],
    });
    expect(bridgeMock.automationShareImpact).toHaveBeenCalledTimes(1);
  });
});

describe("EmailShareForm", () => {
  it("invites, then clears the field for the next address and says what to do next", async () => {
    const user = userEvent.setup();
    render(
      <EmailShareForm workspaceId="ws-1" target={{ kind: "paths", paths: ["docs/plan.md"] }} />,
    );

    const field = screen.getByTestId<HTMLInputElement>("share-email");
    await user.type(field, "friend@dohc.test");
    await user.click(screen.getByTestId("share-create"));

    expect(bridgeMock.createRelayShare).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      recipientEmail: "friend@dohc.test",
      access: "view",
      paths: ["docs/plan.md"],
    });
    // The check sends what sync recorded, so the server knows where the shared files are.
    expect(bridgeMock.automationShareImpact.mock.invocationCallOrder[0]!).toBeLessThan(
      bridgeMock.createRelayShare.mock.invocationCallOrder[0]!,
    );
    const status = await screen.findByText(/^Invited/);
    expect(status.getAttribute("role")).toBe("status");
    expect(status.textContent).toBe(
      "Invited friend@dohc.test. Copy the invitation and send it to them.",
    );
    expect(field.value).toBe("");
    expect(document.activeElement).toBe(field);
    expect(screen.getByTestId("share-create").textContent).toBe("Invite");

    const copy = screen.getByRole("button", { name: "Copy invitation" });
    expect(copy).toBe(screen.getByTestId("share-invitation-copy"));
    await user.click(copy);
    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(SHARE_CODE));
    expect(await screen.findByRole("button", { name: "Invitation copied" })).toBe(copy);
  });

  it.each([
    ["the address that opens it", { canvasInvitationUrl: CANVAS_ADDRESS }, CANVAS_ADDRESS],
    ["its share code from an older server", {}, SHARE_CODE],
  ])("copies a canvas invitation as %s, never the browser link", async (_what, given, copied) => {
    const user = userEvent.setup();
    bridgeMock.createRelayShare.mockResolvedValue({
      shareId: "share-1",
      grantId: "grant-1",
      shareCode: SHARE_CODE,
      browserInvitationUrl: "https://share.dohc.test/s/edit/grant-1",
      ...given,
      recipientEmail: "friend@dohc.test",
      invitationEmail: "unavailable",
    });
    render(
      <EmailShareForm
        workspaceId="ws-1"
        target={{
          kind: "paths",
          paths: ["canvas-11111111-2222-4333-8444-555555555555"],
          label: "Print fair",
          canvas: { id: "11111111-2222-4333-8444-555555555555" },
        }}
        canvasLists={{
          inventory: undefined,
          lists: [],
          collections: [],
          files: [],
          missed: false,
          retry: async () => undefined,
          pending: false,
          room: "room-1",
          roomRead: undefined,
          roomFailed: false,
          retryRoom: () => undefined,
          readRoom: async () => "room-1",
        }}
      />,
      {
        wrapper: ({ children }) => (
          <WorkspaceSessionProvider workspaceId="ws-1">{children}</WorkspaceSessionProvider>
        ),
      },
    );
    await user.type(screen.getByTestId("share-email"), "friend@dohc.test");
    await user.click(screen.getByTestId("share-create"));
    await user.click(await screen.findByRole("button", { name: "Copy invitation" }));
    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(copied));
  });
});
