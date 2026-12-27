// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerAccountDeletionPreview } from "@dohc/cli/account";
import { ServerAccountDeleteDialog } from "./ServerAccountDeleteDialog";

const bridgeMock = {
  previewServerAccountDeletion: vi.fn(),
  deleteServerAccount: vi.fn(),
  platform: "linux",
  onCloudSessionChanged: () => () => undefined,
};

vi.mock("./bridge", () => ({
  bridge: () => bridgeMock,
}));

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

beforeEach(() => {
  vi.resetAllMocks();
  bridgeMock.previewServerAccountDeletion.mockResolvedValue(preview);
});

afterEach(cleanup);

function renderDialog() {
  const props = {
    email: "ice@dohc.dev",
    server,
    onClose: vi.fn(),
    onDeleted: vi.fn(),
    onError: vi.fn(),
  };
  return { props, ...render(<ServerAccountDeleteDialog {...props} />) };
}

function typePassword(value: string) {
  fireEvent.change(screen.getByTestId("server-account-delete-password"), { target: { value } });
}

describe("ServerAccountDeleteDialog", () => {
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
        ok: true,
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
});
