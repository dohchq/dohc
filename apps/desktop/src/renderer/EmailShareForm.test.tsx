// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmailShareForm } from "./EmailShareForm";

const SHARE_CODE = "dohc-share:share-1:http://relay.test";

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

  it("drops a check still running when the share on screen changes, so Invite never makes the old one", async () => {
    const user = userEvent.setup();
    let answer: (value: { stops: [] }) => void = () => undefined;
    bridgeMock.automationShareImpact.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    render(<EmailShareForm workspaceId="ws-1" target={{ kind: "paths", paths: ["Trip"] }} />);
    await user.type(screen.getByTestId("share-email"), "ana@dohc.test");
    await chooseAccess(user, "edit");
    await user.click(screen.getByTestId("share-create"));
    expect(screen.getByTestId("share-create").textContent).toBe("Checking automations…");

    await chooseAccess(user, "view");
    await act(async () => answer({ stops: [] }));
    expect(bridgeMock.createRelayShare).not.toHaveBeenCalled();
    expect(screen.getByTestId("share-create").textContent).toBe("Invite");

    await user.click(screen.getByTestId("share-create"));
    expect(bridgeMock.createRelayShare).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws-1",
      recipientEmail: "ana@dohc.test",
      access: "view",
      paths: ["Trip"],
    });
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

  it("ignores a creation response after the workspace changes, yet says a share was sent", async () => {
    let complete!: (result: unknown) => void;
    bridgeMock.createRelayShare.mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    const sent = vi.fn();
    const user = userEvent.setup();
    const view = render(
      <EmailShareForm
        workspaceId="ws-1"
        target={{ kind: "paths", paths: ["docs"] }}
        onSent={sent}
      />,
    );
    await user.type(screen.getByTestId("share-email"), "friend@dohc.test");
    await user.click(screen.getByTestId("share-create"));
    view.rerender(
      <EmailShareForm
        workspaceId="ws-2"
        target={{ kind: "paths", paths: ["docs"] }}
        onSent={sent}
      />,
    );
    await act(async () =>
      complete({
        shareId: "old-share",
        grantId: "old-grant",
        shareCode: SHARE_CODE,
        recipientEmail: "friend@dohc.test",
        browserInvitationUrl: "https://share.example.test/s/edit/old-grant",
      }),
    );
    expect(sent).toHaveBeenCalledOnce();
    expect(screen.queryByText(/^Invited/)).toBeNull();
    expect(screen.queryByTestId("share-invitation-copy")).toBeNull();
    expect(screen.getByTestId<HTMLInputElement>("share-email").value).toBe("friend@dohc.test");
    expect(screen.getByTestId("share-create").hasAttribute("disabled")).toBe(false);
  });

  it("shows the handler's honest error copy (secret refusal), stripped of IPC noise, and returns to the field", async () => {
    bridgeMock.createRelayShare.mockRejectedValue(
      new Error(
        "Error invoking remote method 'desktop:create-relay-share': Error: Secret files can't be shared.",
      ),
    );
    const user = userEvent.setup();
    render(<EmailShareForm workspaceId="ws-1" target={{ kind: "paths", paths: [".env"] }} />);
    const field = screen.getByTestId("share-email");
    await user.type(field, "friend@dohc.test");
    await user.click(screen.getByTestId("share-create"));
    const error = await screen.findByTestId("share-error");
    expect(error.textContent).toBe("Secret files can't be shared.");
    expect(field.hasAttribute("aria-invalid")).toBe(false);
    expect(field.getAttribute("aria-describedby")).toBe(error.id);
    expect(document.activeElement).toBe(field);
  });
});
