// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerAccountDeletionPreview } from "@dohc/cli/account";
import type { DohcDesktopBridge } from "../ipc/bridgeContract";
import { CloudLogin } from "./CloudLogin";
import { ServerAccountDeleteDialog } from "./ServerAccountDeleteDialog";
import { deferred } from "../testing/deferred";

type SessionListener = Parameters<DohcDesktopBridge["onCloudSessionChanged"]>[0];
const sessionListeners = new Set<SessionListener>();
const bridgeMock = {
  cloudStatus: vi.fn(),
  cloudLogout: vi.fn(),
  cloudLoginStart: vi.fn(),
  cloudLoginPoll: vi.fn(),
  previewServerAccountDeletion: vi.fn(),
  deleteServerAccount: vi.fn(),
  platform: "linux",
  getUpdateState: vi.fn(),
  onUpdateState: vi.fn(),
  onCloudSessionChanged: (listener: SessionListener) => {
    sessionListeners.add(listener);
    return () => {
      sessionListeners.delete(listener);
    };
  },
};

vi.mock("./bridge", () => ({
  bridge: () => bridgeMock,
}));
const opened = vi.hoisted(() => vi.fn());
vi.mock("./linkActivation", () => ({ openLinkExternally: opened }));

const server = "https://dohc.example.test";
const preview: ServerAccountDeletionPreview = {
  email: "ice@dohc.dev",
  server,
  workspaces: [
    { workspaceId: "ws-notes", name: "Notes" },
    { workspaceId: "ws-trip", name: "Trip to Lisbon" },
  ],
  workspacesElsewhere: 2,
  storedBytes: 5 * 1024 * 1024,
  ownedShareCount: 3,
  heldGrantCount: 1,
  previewToken: "token-1",
};
const connected = {
  connected: true,
  email: "ice@dohc.dev",
  serverUrl: server,
  workspaceSynced: false,
};

beforeEach(() => {
  vi.resetAllMocks();
  bridgeMock.cloudStatus.mockResolvedValue(connected);
  bridgeMock.previewServerAccountDeletion.mockResolvedValue(preview);
  bridgeMock.getUpdateState.mockResolvedValue({ status: "idle", message: "Up to date" });
  bridgeMock.onUpdateState.mockReturnValue(() => undefined);
});

afterEach(() => {
  cleanup();
  sessionListeners.clear();
  vi.useRealTimers();
});

function renderDialog(overrides: Partial<Parameters<typeof ServerAccountDeleteDialog>[0]> = {}) {
  const props = {
    email: "ice@dohc.dev",
    server,
    onClose: vi.fn(),
    onDeleted: vi.fn(),
    onError: vi.fn(),
    ...overrides,
  };
  return { props, ...render(<ServerAccountDeleteDialog {...props} />) };
}

function typePassword(value: string) {
  fireEvent.change(screen.getByTestId("server-account-delete-password"), { target: { value } });
}

describe("ServerAccountDeleteDialog", () => {
  it("names what the server deletes and what stays before it asks for the password", async () => {
    renderDialog();
    const scope = await screen.findByTestId("server-account-delete-scope");
    const dialog = screen.getByRole("dialog");

    expect(screen.getByText("Delete ice@dohc.dev on this server?")).toBeTruthy();
    expect(screen.getByTestId("server-account-delete-server").textContent).toBe(server);
    expect([...scope.querySelectorAll("li")].map((row) => row.textContent)).toEqual([
      "Notes",
      "Trip to Lisbon",
      "2 workspaces not on this computer",
    ]);
    expect(screen.getByTestId("server-account-delete-size").textContent).toBe(
      "5.0 MB of files, data, apps, chats, and history",
    );
    expect(screen.getByTestId("server-account-delete-shares").textContent).toBe(
      "3 shares you own end. People you shared with lose access and keep their copies.",
    );
    // The server counts revoked grants too, so the dialog names no number.
    expect(screen.getByTestId("server-account-delete-grants").textContent).toBe(
      "Your access to received shares ends.",
    );
    expect(dialog.textContent).toContain("Workspaces on this computer stay, with their files.");
    expect(dialog.textContent).toContain(
      "This cannot be undone. If you create an account again later, this server will not accept your old copies of these workspaces.",
    );
    expect(dialog.textContent).toContain("The server's backups keep this data until they expire.");
    expect(dialog.textContent).not.toMatch(/\d+ days/);

    const confirm = screen.getByTestId("server-account-delete-confirm") as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    typePassword("correct horse");
    expect(confirm.disabled).toBe(false);
  });

  it("sends an account without a password to set one before it can confirm", async () => {
    bridgeMock.previewServerAccountDeletion.mockResolvedValue({ ...preview, hasPassword: false });
    renderDialog();
    const notice = await screen.findByTestId("server-account-delete-set-password");

    expect(screen.queryByTestId("server-account-delete-password")).toBeNull();
    expect(
      (screen.getByTestId("server-account-delete-confirm") as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(
      screen.getByRole("button", { name: "Set a password first to confirm account deletion" }),
    );
    expect(notice.textContent).toContain("This account signs in without a password.");
    expect(notice.textContent).toContain(
      "Setting one signs this computer out, so sign in again before you delete.",
    );
    expect(opened).toHaveBeenCalledWith(`${server}/account/forgot-password`);
  });

  it("deletes with the reviewed token and the typed password, and passes on a failed disconnect", async () => {
    bridgeMock.deleteServerAccount.mockResolvedValue({
      ok: true,
      finished: true,
      email: "ice@dohc.dev",
      server,
      disconnectError: "store failed",
    });
    const { props } = renderDialog();
    await screen.findByTestId("server-account-delete-scope");
    typePassword("correct horse");
    fireEvent.click(screen.getByTestId("server-account-delete-confirm"));

    await waitFor(() =>
      expect(props.onDeleted).toHaveBeenCalledWith({
        finished: true,
        email: "ice@dohc.dev",
        server,
        disconnectError: "store failed",
      }),
    );
    expect(bridgeMock.deleteServerAccount).toHaveBeenCalledWith({
      server,
      previewToken: "token-1",
      password: "correct horse",
    });
  });

  it("shows a fresh review when what deletion removes changed", async () => {
    bridgeMock.previewServerAccountDeletion
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({ ...preview, workspacesElsewhere: 3, previewToken: "token-2" });
    bridgeMock.deleteServerAccount.mockResolvedValue({
      ok: false,
      code: "preview-changed",
      reason: "Review it again.",
    });
    const { props } = renderDialog();
    await screen.findByTestId("server-account-delete-scope");
    typePassword("correct horse");
    fireEvent.click(screen.getByTestId("server-account-delete-confirm"));

    expect((await screen.findByTestId("server-account-delete-changed")).textContent).toBe(
      "The account data changed, or this review expired. Check the updated list.",
    );
    expect((await screen.findByTestId("server-account-delete-elsewhere")).textContent).toBe(
      "3 workspaces not on this computer",
    );
    expect((screen.getByTestId("server-account-delete-password") as HTMLInputElement).value).toBe(
      "",
    );
    expect(bridgeMock.previewServerAccountDeletion).toHaveBeenCalledTimes(2);
    expect(props.onDeleted).not.toHaveBeenCalled();

    bridgeMock.deleteServerAccount.mockResolvedValue({
      ok: true,
      finished: true,
      email: "ice@dohc.dev",
      server,
      disconnectError: null,
    });
    typePassword("correct horse");
    fireEvent.click(screen.getByTestId("server-account-delete-confirm"));
    await waitFor(() =>
      expect(bridgeMock.deleteServerAccount).toHaveBeenLastCalledWith({
        server,
        previewToken: "token-2",
        password: "correct horse",
      }),
    );
  });

  it("keeps a wrong password beside the field and the dialog open", async () => {
    bridgeMock.deleteServerAccount.mockResolvedValue({
      ok: false,
      code: "wrong-password",
      reason: "The password is incorrect.",
    });
    const { props } = renderDialog();
    await screen.findByTestId("server-account-delete-scope");
    typePassword("wrong");
    fireEvent.click(screen.getByTestId("server-account-delete-confirm"));

    expect((await screen.findByTestId("server-account-delete-password-problem")).textContent).toBe(
      "The password is incorrect.",
    );
    const field = screen.getByTestId("server-account-delete-password") as HTMLInputElement;
    expect(field.value).toBe("");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(props.onError).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("ignores a delete that answers after the dialog closed", async () => {
    const slow = deferred<{
      ok: true;
      finished: boolean;
      email: string;
      server: string;
      disconnectError: string | null;
    }>();
    bridgeMock.deleteServerAccount.mockReturnValue(slow.promise);
    const { props, unmount } = renderDialog();
    await screen.findByTestId("server-account-delete-scope");
    typePassword("correct horse");
    fireEvent.click(screen.getByTestId("server-account-delete-confirm"));
    await waitFor(() => expect(bridgeMock.deleteServerAccount).toHaveBeenCalledOnce());
    unmount();

    await act(async () => {
      slow.resolve({
        ok: true,
        finished: true,
        email: "ice@dohc.dev",
        server,
        disconnectError: null,
      });
    });
    expect(props.onDeleted).not.toHaveBeenCalled();
  });
});

it("offers no deletion in the connect panel's account row", async () => {
  render(<CloudLogin />);
  await screen.findByTestId("settings-row-account");
  expect(screen.getByTestId("cloud-disconnect")).toBeTruthy();
  expect(screen.queryByTestId("cloud-account-more")).toBeNull();
  expect(screen.queryByTestId("cloud-delete-account")).toBeNull();
});
