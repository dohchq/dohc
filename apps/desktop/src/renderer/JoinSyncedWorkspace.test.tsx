// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { deferred } from "../testing/deferred";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JoinSyncedWorkspace } from "./JoinSyncedWorkspace";

const bridgeMock = {
  cloudStatus: vi.fn(),
  cloudJoinWorkspace: vi.fn(),
  pickWorkspaceRoot: vi.fn(),
  cloudLoginStart: vi.fn(),
  cloudLoginPoll: vi.fn(),
  cloudLogout: vi.fn(),
  openExternalUrl: vi.fn(),
  listCloudSyncedHomes: vi.fn(),
  onCloudSessionChanged: vi.fn(),
  onHomeDownloadProgress: vi.fn(),
};

vi.mock("./bridge", () => ({
  bridge: () => bridgeMock,
}));

const JOINED = {
  workspaceId: "ws-joined",
  rootPath: "/home/sam/dohc/notes",
  kind: "personal" as const,
  mode: "local-first" as const,
};

beforeEach(() => {
  vi.resetAllMocks();
  bridgeMock.cloudStatus.mockResolvedValue({
    connected: true,
    settled: true,
    sessionKey: "account-a",
    serverUrl: "https://account.example.test",
    email: "ice@dohc.dev",
  });
  bridgeMock.pickWorkspaceRoot.mockResolvedValue("/home/sam/dohc/notes");
  bridgeMock.cloudJoinWorkspace.mockResolvedValue({ workspace: JOINED });
  bridgeMock.listCloudSyncedHomes.mockResolvedValue({ homes: [] });
  bridgeMock.onCloudSessionChanged.mockReturnValue(() => undefined);
});

afterEach(() => {
  cleanup();
});

function expectFieldError(field: HTMLElement, id: string, message: string) {
  const alert = document.getElementById(id);
  expect(alert?.getAttribute("role")).toBe("alert");
  expect(alert?.textContent).toBe(message);
  // A button takes no aria-invalid; the folder chip carries only the description.
  if (field.tagName !== "BUTTON") expect(field.getAttribute("aria-invalid")).toBe("true");
  expect(field.getAttribute("aria-describedby")).toBe(id);
}

async function fillJoinForm(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Use a workspace code" }));
  await user.type(
    await screen.findByTestId("join-sync-code"),
    "dohc-sync:ws-joined:http://localhost:1788",
  );
  await user.click(screen.getByTestId("join-choose-folder"));
  await waitFor(() =>
    expect(screen.getByTestId("join-choose-folder").getAttribute("title")).toBe(
      "/home/sam/dohc/notes",
    ),
  );
}

describe("JoinSyncedWorkspace", () => {
  it("counts the files a first download has brought, for the home it is joining", async () => {
    const user = userEvent.setup();
    let progress!: (event: { workspaceId: string; files: number }) => void;
    const stop = vi.fn();
    bridgeMock.onHomeDownloadProgress.mockImplementation((listener: typeof progress) => {
      progress = listener;
      return stop;
    });
    const joined = deferred<{ workspace: typeof JOINED }>();
    bridgeMock.cloudJoinWorkspace.mockReturnValue(joined.promise);
    const ready = vi.fn();
    render(<JoinSyncedWorkspace onWorkspaceReady={ready} onBack={vi.fn()} />);
    await fillJoinForm(user);
    await user.click(screen.getByTestId("join-workspace-start"));
    expect(await screen.findByText("Your home opens when all of it is here.")).toBeTruthy();
    expect(screen.queryByTestId("join-progress")).toBeNull();
    act(() => progress({ workspaceId: "ws-other", files: 9 }));
    expect(screen.queryByTestId("join-progress")).toBeNull();
    act(() => progress({ workspaceId: "ws-joined", files: 1200 }));
    expect(screen.getByTestId("join-progress").textContent).toBe("Downloaded 1,200 files so far.");
    await act(async () => joined.resolve({ workspace: JOINED }));
    await waitFor(() => expect(ready).toHaveBeenCalled());
    expect(stop).toHaveBeenCalled();
  });

  it("offers Drive and a server address on a fresh computer", async () => {
    const user = userEvent.setup();
    bridgeMock.cloudStatus.mockResolvedValue({ connected: false });
    render(<JoinSyncedWorkspace onWorkspaceReady={vi.fn()} onBack={vi.fn()} />);
    expect(await screen.findByRole("button", { name: "Sign in to dohc Drive" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Use your own server" }));
    expect(screen.getByLabelText("Server address")).toBeTruthy();
  });

  it("selects an owned home without exposing its code and keeps manual entry available", async () => {
    const user = userEvent.setup();
    bridgeMock.listCloudSyncedHomes.mockResolvedValue({
      homes: [{ workspaceId: "ws-home", name: "Studio", relayUrl: "https://relay.example.test" }],
    });
    render(<JoinSyncedWorkspace onWorkspaceReady={vi.fn()} onBack={vi.fn()} />);
    const home = await screen.findByRole("button", { name: "Studio" });
    expect(screen.getByText("https://account.example.test")).toBeTruthy();
    expect(screen.getByTestId("cloud-disconnect")).toBeTruthy();
    // The only home is already chosen, and nothing downloads until Join.
    expect(home.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId<HTMLButtonElement>("join-workspace-start").disabled).toBe(false);
    expect(bridgeMock.cloudJoinWorkspace).not.toHaveBeenCalled();
    await user.click(home);
    expect(home.getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByTestId("join-sync-code")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Use a workspace code" }));
    expect((screen.getByTestId("join-sync-code") as HTMLInputElement).value).toBe("");
    expect(home.getAttribute("aria-pressed")).toBe("false");
  });

  it("asks which home when the account has more than one", async () => {
    bridgeMock.listCloudSyncedHomes.mockResolvedValue({
      homes: ["Studio", "Trips"].map((name) => ({
        workspaceId: `ws-${name.toLowerCase()}`,
        name,
        relayUrl: "https://relay.example.test",
      })),
    });
    render(<JoinSyncedWorkspace onWorkspaceReady={vi.fn()} onBack={vi.fn()} />);
    const home = await screen.findByRole("button", { name: "Studio" });
    expect(home.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByTestId<HTMLButtonElement>("join-workspace-start").disabled).toBe(true);
  });

  it("keeps an explicit folder while entering or correcting a manual code", async () => {
    const user = userEvent.setup();
    render(<JoinSyncedWorkspace onWorkspaceReady={vi.fn()} onBack={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: "Use a workspace code" }));
    await user.click(screen.getByTestId("join-choose-folder"));
    await user.type(
      screen.getByTestId("join-sync-code"),
      "dohc-sync:ws-joined:http://localhost:1789{Backspace}8{Enter}",
    );
    expect(bridgeMock.cloudJoinWorkspace).toHaveBeenCalledWith({
      sessionKey: "account-a",
      syncCode: "dohc-sync:ws-joined:http://localhost:1788",
      rootPath: JOINED.rootPath,
    });
  });

  it("ignores the old list arriving after a sign-out elsewhere", async () => {
    const first = deferred<{ homes: { workspaceId: string; name: string; relayUrl: string }[] }>();
    bridgeMock.listCloudSyncedHomes.mockReturnValueOnce(first.promise);
    render(<JoinSyncedWorkspace onWorkspaceReady={vi.fn()} onBack={vi.fn()} />);
    await waitFor(() => expect(bridgeMock.listCloudSyncedHomes).toHaveBeenCalledOnce());
    bridgeMock.cloudStatus.mockResolvedValue({ connected: false, settled: true });
    const change = bridgeMock.onCloudSessionChanged.mock.calls[0]![0];
    await act(async () => change({ phase: "ready", sessionKey: null, settled: true }));
    await act(async () =>
      first.resolve({
        homes: [{ workspaceId: "ws-home", name: "Studio", relayUrl: "https://relay.example.test" }],
      }),
    );
    expect(screen.queryByText("Studio")).toBeNull();
    expect(await screen.findByRole("button", { name: "Sign in to dohc Drive" })).toBeTruthy();
    expect(bridgeMock.listCloudSyncedHomes).toHaveBeenCalledOnce();
  });

  it("discards the previous account's selection, folder, passphrase and late join result", async () => {
    const user = userEvent.setup();
    const ready = vi.fn();
    const joining = deferred<{ workspace: typeof JOINED }>();
    bridgeMock.listCloudSyncedHomes.mockResolvedValueOnce({
      homes: [{ workspaceId: "ws-home", name: "Studio", relayUrl: "https://relay.example.test" }],
    });
    bridgeMock.cloudJoinWorkspace
      .mockRejectedValueOnce(new Error("Passphrase required to unlock synced secrets."))
      .mockReturnValueOnce(joining.promise);
    render(<JoinSyncedWorkspace onWorkspaceReady={ready} onBack={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: "Studio" }));
    await user.click(screen.getByTestId("join-choose-folder"));
    await user.click(screen.getByTestId("join-workspace-start"));
    await user.type(await screen.findByLabelText("Protected-file passphrase"), "example{Enter}");
    expect(bridgeMock.cloudJoinWorkspace).toHaveBeenCalledTimes(2);
    const change = bridgeMock.onCloudSessionChanged.mock.calls[0]![0];
    act(() => change({ phase: "changing", sessionKey: "other", settled: false }));
    expect(screen.queryByText("Studio")).toBeNull();
    expect(screen.queryByLabelText("Protected-file passphrase")).toBeNull();
    bridgeMock.cloudStatus.mockResolvedValue({
      connected: true,
      email: "other@example.test",
      sessionKey: "other",
      settled: true,
    });
    await act(async () => change({ phase: "ready", sessionKey: "other", settled: false }));
    expect(bridgeMock.cloudStatus).toHaveBeenCalledTimes(1);
    await act(async () => change({ phase: "ready", sessionKey: "other", settled: true }));
    await act(async () => joining.resolve({ workspace: JOINED }));
    expect(ready).not.toHaveBeenCalled();
    expect(await screen.findByText("other@example.test")).toBeTruthy();
    expect(screen.queryByTitle(JOINED.rootPath)).toBeNull();
  });

  it("keeps the chosen folder when passphrase is required or wrong before files are written", async () => {
    const user = userEvent.setup();
    const onReady = vi.fn();
    bridgeMock.cloudJoinWorkspace
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'desktop:cloud-join-workspace': Error: " +
            "Passphrase required to unlock synced secrets.",
        ),
      )
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'desktop:cloud-join-workspace': Error: " +
            "Passphrase could not unlock synced secrets.",
        ),
      )
      .mockResolvedValueOnce({ workspace: JOINED });
    render(<JoinSyncedWorkspace onWorkspaceReady={onReady} onBack={() => {}} />);
    await fillJoinForm(user);

    await user.click(screen.getByTestId("join-workspace-start"));
    const passphrase = await screen.findByLabelText("Protected-file passphrase");
    await waitFor(() => expect(document.activeElement).toBe(passphrase));
    expect(screen.queryByTestId("join-used-folder")).toBeNull();
    expect(screen.getByTestId("join-choose-folder").getAttribute("title")).toBe(
      "/home/sam/dohc/notes",
    );

    await user.type(passphrase, "wrong passphrase{Enter}");
    await waitFor(() =>
      expectFieldError(
        passphrase,
        "join-sync-passphrase-error",
        "That passphrase did not unlock the protected files.",
      ),
    );
    expect(screen.queryByTestId("join-used-folder")).toBeNull();
    expect(screen.getByTestId("join-choose-folder").getAttribute("title")).toBe(
      "/home/sam/dohc/notes",
    );
    expect(bridgeMock.pickWorkspaceRoot).toHaveBeenCalledTimes(1);

    await user.clear(passphrase);
    await user.type(passphrase, "right passphrase{Enter}");
    await waitFor(() =>
      expect(bridgeMock.cloudJoinWorkspace).toHaveBeenLastCalledWith({
        sessionKey: "account-a",
        syncCode: "dohc-sync:ws-joined:http://localhost:1788",
        rootPath: "/home/sam/dohc/notes",
        passphrase: "right passphrase",
      }),
    );
    await waitFor(() => expect(onReady).toHaveBeenCalledWith(JOINED));
  });

  it("offers to finish a paused download without entering the incomplete workspace", async () => {
    const user = userEvent.setup();
    const onReady = vi.fn();
    bridgeMock.cloudJoinWorkspace.mockResolvedValueOnce({ pendingRoot: JOINED.rootPath });
    render(<JoinSyncedWorkspace onWorkspaceReady={onReady} onBack={vi.fn()} />);
    await fillJoinForm(user);
    await user.click(screen.getByTestId("join-workspace-start"));
    expect(onReady).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("Download paused");
    expect(screen.queryByTestId("join-choose-folder")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Finish download" }));
    expect(bridgeMock.cloudJoinWorkspace).toHaveBeenLastCalledWith({
      sessionKey: "account-a",
      syncCode: "dohc-sync:ws-joined:http://localhost:1788",
      resume: true,
    });
    expect(bridgeMock.pickWorkspaceRoot).toHaveBeenCalledOnce();
    expect(onReady).toHaveBeenCalledWith(JOINED);
  });

  it("drops the used folder and passphrase when editing a paused transfer's code", async () => {
    const user = userEvent.setup();
    const onReady = vi.fn();
    bridgeMock.cloudJoinWorkspace
      .mockRejectedValueOnce(new Error("Passphrase required to unlock synced secrets."))
      .mockResolvedValueOnce({ pendingRoot: JOINED.rootPath });
    render(<JoinSyncedWorkspace onWorkspaceReady={onReady} onBack={vi.fn()} />);
    await fillJoinForm(user);
    await user.click(screen.getByTestId("join-workspace-start"));
    await user.type(await screen.findByTestId("join-sync-passphrase"), "original{Enter}");
    expect(screen.getByRole("alert").textContent).toContain("Download paused");
    expect(onReady).not.toHaveBeenCalled();
    const code = screen.getByTestId("join-sync-code");
    await user.clear(code);
    await user.type(code, "dohc-sync:ws-other:http://localhost:1788{Enter}");
    expect(bridgeMock.cloudJoinWorkspace).toHaveBeenLastCalledWith({
      sessionKey: "account-a",
      syncCode: "dohc-sync:ws-other:http://localhost:1788",
    });
    expect(screen.queryByTitle(JOINED.rootPath)).toBeNull();
    expect(screen.queryByTestId("join-sync-passphrase")).toBeNull();
  });

  it("finishes a verified pending download in its original folder", async () => {
    const user = userEvent.setup();
    const onReady = vi.fn();
    bridgeMock.listCloudSyncedHomes.mockResolvedValue({
      homes: [
        {
          workspaceId: "ws-home",
          name: "Studio",
          relayUrl: "https://relay.example.test",
          pendingRoot: JOINED.rootPath,
        },
      ],
    });
    render(<JoinSyncedWorkspace onWorkspaceReady={onReady} onBack={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: /Studio.*Finish download/ }));
    expect(screen.getByText(/Continue in/).textContent).toContain(JOINED.rootPath);
    expect(screen.queryByTestId("join-choose-folder")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Finish download" }));
    expect(bridgeMock.cloudJoinWorkspace).toHaveBeenCalledWith({
      sessionKey: "account-a",
      syncCode: "dohc-sync:ws-home:https://relay.example.test",
      resume: true,
    });
    expect(onReady).toHaveBeenCalledWith(JOINED);
  });

  it("reports the partial folder and retries in a fresh default without opening the picker", async () => {
    const user = userEvent.setup();
    const onReady = vi.fn();
    bridgeMock.listCloudSyncedHomes.mockResolvedValue({
      homes: [{ workspaceId: "ws-home", name: "Studio", relayUrl: "https://relay.example.test" }],
    });
    bridgeMock.cloudJoinWorkspace.mockRejectedValueOnce(
      new Error(
        "dohc could not download the workspace. Files stay in /home/sam/dohc/Studio. Check your connection, then try again.",
      ),
    );
    render(<JoinSyncedWorkspace onWorkspaceReady={onReady} onBack={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: "Studio" }));
    await user.click(screen.getByTestId("join-workspace-start"));
    expect((await screen.findByTestId("join-error")).textContent).toContain(
      "/home/sam/dohc/Studio",
    );
    await user.click(screen.getByTestId("join-workspace-start"));
    expect(bridgeMock.cloudJoinWorkspace).toHaveBeenLastCalledWith({
      sessionKey: "account-a",
      syncCode: "dohc-sync:ws-home:https://relay.example.test",
      preferredName: "Studio",
    });
    expect(bridgeMock.pickWorkspaceRoot).not.toHaveBeenCalled();
    expect(onReady).toHaveBeenCalledWith(JOINED);
  });

  it("keeps the passphrase prompt and uses a fresh automatic folder if files were already written", async () => {
    const user = userEvent.setup();
    const onReady = vi.fn();
    bridgeMock.cloudJoinWorkspace
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'desktop:cloud-join-workspace': Error: " +
            "Passphrase required to unlock synced secrets. Files stay in /home/sam/dohc/notes. dohc will use a new folder when you try again.",
        ),
      )
      .mockResolvedValueOnce({ workspace: JOINED });
    render(<JoinSyncedWorkspace onWorkspaceReady={onReady} onBack={() => {}} />);
    await fillJoinForm(user);

    await user.click(screen.getByTestId("join-workspace-start"));
    const passphrase = await screen.findByLabelText("Protected-file passphrase");
    expect(passphrase).toBe(screen.getByTestId("join-sync-passphrase"));
    await waitFor(() => expect(document.activeElement).toBe(passphrase));
    expectFieldError(
      passphrase,
      "join-sync-passphrase-error",
      "Enter the protected-file passphrase.",
    );
    expect(screen.queryByTestId("join-error")).toBeNull();
    expect(screen.getByTestId("join-used-folder").textContent).toContain(
      "Files stay in /home/sam/dohc/notes.",
    );
    expect(screen.getByTestId("join-choose-folder").textContent).toContain("New folder in dohc");

    await user.type(passphrase, "shared protected-files passphrase");
    expect(passphrase.getAttribute("aria-invalid")).toBeNull();
    await user.type(passphrase, "{Enter}");
    expect(bridgeMock.cloudJoinWorkspace).toHaveBeenCalledTimes(2);
    expect(bridgeMock.pickWorkspaceRoot).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(bridgeMock.cloudJoinWorkspace).toHaveBeenLastCalledWith({
        sessionKey: "account-a",
        syncCode: "dohc-sync:ws-joined:http://localhost:1788",
        passphrase: "shared protected-files passphrase",
      }),
    );
    await waitFor(() => expect(onReady).toHaveBeenCalledWith(JOINED));
  });

  it("drops the protected-file passphrase when the workspace code changes", async () => {
    const user = userEvent.setup();
    bridgeMock.cloudJoinWorkspace
      .mockRejectedValueOnce(new Error("Passphrase required to unlock synced secrets."))
      .mockResolvedValueOnce({ workspace: JOINED });
    render(<JoinSyncedWorkspace onWorkspaceReady={() => {}} onBack={() => {}} />);
    await fillJoinForm(user);

    await user.click(screen.getByTestId("join-workspace-start"));
    await user.type(await screen.findByTestId("join-sync-passphrase"), "workspace A passphrase");

    const code = screen.getByTestId("join-sync-code");
    await user.clear(code);
    await user.type(code, "dohc-sync:ws-other:http://localhost:1788");
    expect(screen.queryByTestId("join-sync-passphrase")).toBeNull();

    bridgeMock.pickWorkspaceRoot.mockResolvedValue("/home/sam/dohc/other");
    await user.click(screen.getByTestId("join-choose-folder"));
    await user.click(screen.getByTestId("join-workspace-start"));
    await waitFor(() =>
      expect(bridgeMock.cloudJoinWorkspace).toHaveBeenLastCalledWith({
        sessionKey: "account-a",
        syncCode: "dohc-sync:ws-other:http://localhost:1788",
        rootPath: "/home/sam/dohc/other",
      }),
    );
  });

  it("starts over when a synced home is picked after a passphrase prompt", async () => {
    const user = userEvent.setup();
    bridgeMock.listCloudSyncedHomes.mockResolvedValue({
      homes: [{ workspaceId: "ws-home", name: "Studio", relayUrl: "https://relay.example.test" }],
    });
    bridgeMock.cloudJoinWorkspace
      .mockRejectedValueOnce(new Error("Passphrase could not unlock synced secrets."))
      .mockResolvedValueOnce({ workspace: JOINED });
    render(<JoinSyncedWorkspace onWorkspaceReady={() => {}} onBack={() => {}} />);
    await fillJoinForm(user);
    await user.click(screen.getByTestId("join-workspace-start"));
    await user.type(await screen.findByTestId("join-sync-passphrase"), "workspace A passphrase");

    await user.click(await screen.findByRole("button", { name: "Studio" }));
    expect(screen.queryByTestId("join-sync-passphrase")).toBeNull();
    expect(screen.queryByTestId("join-sync-passphrase-error")).toBeNull();
    expect(screen.queryByTestId("join-sync-code")).toBeNull();
    expect(screen.queryByTitle(JOINED.rootPath)).toBeNull();
    await user.click(screen.getByTestId("join-choose-folder"));
    await user.click(screen.getByTestId("join-workspace-start"));
    await waitFor(() =>
      expect(bridgeMock.cloudJoinWorkspace).toHaveBeenLastCalledWith({
        sessionKey: "account-a",
        syncCode: "dohc-sync:ws-home:https://relay.example.test",
        rootPath: "/home/sam/dohc/notes",
      }),
    );
  });

  it("keeps a failed connection check apart from signed out, with Try again", async () => {
    const user = userEvent.setup();
    const onConnectionError = vi.fn();
    bridgeMock.cloudStatus.mockRejectedValueOnce(new Error("engine down"));
    render(
      <JoinSyncedWorkspace
        onWorkspaceReady={() => {}}
        onBack={() => {}}
        onConnectionError={onConnectionError}
      />,
    );
    const failed = await screen.findByTestId("join-check-failed");
    expect(screen.queryByTestId("cloud-sync-panel")).toBeNull();
    expect(onConnectionError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "dohc could not check your server connection.",
        serverUrl: null,
      }),
    );

    await user.click(within(failed).getByRole("button", { name: "Try again" }));
    await screen.findByRole("button", { name: "Use a workspace code" });
    expect(bridgeMock.cloudStatus).toHaveBeenCalledTimes(2);
  });
});
