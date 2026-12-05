// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FOLDER_RULE_CHANGED,
  type WorkspaceMembersView,
  type WorkspacePerson,
} from "@dohc/security-contract/workspace-members";
import type { MembersRequest, MembersResult } from "@dohc/cli/members";
import type { CloudStatusResult } from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import type { CloudSettings } from "./CloudSyncSettings";
import type { ReactNode } from "react";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { LEVEL_WORDS, MembersSettings, membersGate } from "./MembersSettings";

const person = (
  overrides: Partial<WorkspacePerson> & Pick<WorkspacePerson, "memberId">,
): WorkspacePerson => ({
  role: "member",
  state: "active",
  name: null,
  paletteSlot: 0,
  email: null,
  invitedAtMs: 1,
  joinedAtMs: 2,
  removedAtMs: null,
  ...overrides,
});
const owner = person({
  memberId: "owner",
  role: "owner",
  name: "Ice",
  paletteSlot: 0,
  email: "ice@test",
  invitedAtMs: null,
});
const ana = person({ memberId: "m-ana", role: "admin", name: "Ana", email: "ana@test" });
const bo = person({ memberId: "m-bo", name: "Bo", email: "bo@test" });
const cy = person({ memberId: "m-cy", state: "invited", email: "cy@test", joinedAtMs: null });
const dee = person({
  memberId: "m-dee",
  state: "removed",
  name: "Dee",
  email: "dee@test",
  removedAtMs: 3,
});

function ownerView(overrides: Partial<WorkspaceMembersView> = {}): WorkspaceMembersView {
  return {
    workspaceId: "ws-1",
    workspaceName: "Community",
    viewer: { memberId: "owner", role: "owner" },
    memberLevel: "comment",
    inviteLink: { enabled: true, url: "https://share.test/join#secret" },
    groupRules: [],
    folderRules: [],
    people: [owner, ana, bo, cy, dee],
    ...overrides,
  };
}
const adminView = () => ownerView({ viewer: { memberId: "m-ana", role: "admin" } });
const memberView = (): WorkspaceMembersView => ({
  workspaceId: "ws-1",
  workspaceName: "Community",
  viewer: { memberId: "m-bo", role: "member" },
  memberLevel: "edit",
  inviteLink: null,
  groupRules: null,
  folderRules: null,
  people: [owner, ana, bo].map((entry) => ({ ...entry, email: null })),
});

const status = (overrides: Partial<CloudStatusResult> = {}): CloudStatusResult => ({
  connected: true,
  settled: true,
  email: "ice@test",
  serverUrl: "https://sync.test",
  workspaceSynced: true,
  workspaceSyncConnected: true,
  workspaceServerUrl: "https://sync.test",
  ...overrides,
});
const cloud = (overrides: Partial<CloudSettings> = {}): CloudSettings => ({
  status: status(),
  unreadable: false,
  onChanged: vi.fn(),
  onConnect: vi.fn(),
  onError: vi.fn(),
  onAccountError: vi.fn(),
  onDeleteAccount: vi.fn(),
  ...overrides,
});

const bridge = {
  workspaceMembers: vi.fn(
    async (_payload: { workspaceId: string; request: MembersRequest }): Promise<MembersResult> => ({
      status: "ready",
      view: ownerView(),
    }),
  ),
  listWorkspaceFiles: vi.fn(async () => ({
    files: [{ path: "Design/Research/notes.md" }, { path: ".dohc/state.json" }],
    folders: ["Drafts"],
  })),
  memberAppsList: vi.fn(async () => ({ apps: [], nextCursor: null, membersCanShare: false })),
  memberAppSharing: vi.fn(async (input: { membersCanShare: boolean }) => input),
};

function renderMembers(overrides: Partial<Parameters<typeof MembersSettings>[0]> = {}) {
  const props: Parameters<typeof MembersSettings>[0] = {
    workspaceId: "ws-1",
    workspaceName: "Community",
    cloud: cloud(),
    onOpenSync: vi.fn(),
    onError: vi.fn(),
    onClearError: vi.fn(),
    ...overrides,
  };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <WorkspaceSessionProvider workspaceId="ws-1">{children}</WorkspaceSessionProvider>
  );
  const view = render(<MembersSettings {...props} />, { wrapper });
  return {
    props,
    view,
    rerender: (next: Partial<typeof props>) =>
      view.rerender(<MembersSettings {...props} {...next} />),
  };
}
const row = (memberId: string) =>
  document.querySelector<HTMLElement>(
    `[data-testid="settings-members-row"][data-member-id="${memberId}"]`,
  )!;
const requests = () => bridge.workspaceMembers.mock.calls.map(([payload]) => payload.request);
async function openMenu(memberId: string) {
  await userEvent.click(within(row(memberId)).getByTestId("settings-members-row-menu"));
  // The menu opens in the top layer, which jsdom does not show.
  return screen.getAllByRole("menuitem", { hidden: true }).map((item) => item.textContent);
}
async function makeAdmin(memberId: string) {
  await openMenu(memberId);
  await userEvent.click(screen.getByRole("menuitem", { hidden: true, name: "Make admin" }));
  await userEvent.click(screen.getByTestId("settings-members-confirm"));
}

beforeEach(() => {
  bridge.workspaceMembers.mockImplementation(async () => ({ status: "ready", view: ownerView() }));
  vi.stubGlobal("dohcDesktop", bridge);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  bridge.workspaceMembers.mockReset();
  vi.clearAllMocks();
});

describe("Folder access", () => {
  const ruleId = `fr_${"1".repeat(32)}`;
  const rule: NonNullable<WorkspaceMembersView["folderRules"]>[number] = {
    ruleId,
    revision: 1,
    members: "edit",
    people: [{ email: "bo@test", level: "view" }],
    folders: [
      { path: "Design/Research", state: "covered" },
      { path: "Old Research", state: "folder-missing" },
      { path: "Drafts", state: "marker-missing" },
    ],
  };
  const section = () => screen.findByRole("region", { name: "Folder access" });

  it("adds a rule as an admin, lists its folders, confirms narrowing, and clears the rule", async () => {
    const saved = { ...rule, revision: 2, members: null };
    const admin = { ...adminView(), memberLevel: "view" as const };
    bridge.workspaceMembers
      .mockResolvedValueOnce({ status: "ready", view: admin })
      .mockResolvedValueOnce({ status: "ready", view: { ...admin, folderRules: [rule] } })
      .mockResolvedValueOnce({ status: "ready", view: { ...admin, folderRules: [saved] } })
      .mockResolvedValueOnce({ status: "ready", view: admin });
    renderMembers();
    const user = userEvent.setup();
    const access = within(await section());
    await user.click(access.getByRole("button", { name: "Add" }));
    const dialog = within(screen.getByRole("dialog", { name: "Add folder access" }));
    // The folder list offers the workspace's folders, not dohc's own.
    await user.type(dialog.getByLabelText("Folder path"), "res");
    const folders = within(await dialog.findByRole("listbox", { name: "Folders" }));
    expect(folders.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Design/Research",
    ]);
    await user.click(folders.getByRole("option", { name: "Design/Research" }));
    expect((dialog.getByLabelText("Folder path") as HTMLInputElement).value).toBe(
      "Design/Research",
    );
    await user.click(
      within(dialog.getByRole("radiogroup", { name: "Member level" })).getByRole("radio", {
        name: "Edit",
      }),
    );
    await user.click(dialog.getByRole("button", { name: "Add person" }));
    // Enter keeps what was typed until a row is chosen, so a match never
    // replaces it.
    await user.keyboard("bo");
    expect(dialog.getByRole("listbox", { name: "People" })).toBeTruthy();
    await user.keyboard("{Enter}");
    expect((dialog.getByLabelText("Email address") as HTMLInputElement).value).toBe("bo");
    expect(
      dialog.getByText("Enter a different, valid email address for each person."),
    ).toBeTruthy();
    await user.clear(dialog.getByLabelText("Email address"));
    // People offers members by name, and leaves out the owner and admins.
    await user.keyboard("{ArrowDown}");
    const people = within(dialog.getByRole("listbox", { name: "People" }));
    expect(people.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Bobo@test",
      "cy@test",
    ]);
    await user.keyboard("{Enter}");
    expect((dialog.getByLabelText("Email address") as HTMLInputElement).value).toBe("bo@test");
    await user.click(dialog.getByRole("button", { name: "Save" }));
    expect(await access.findByText("Design/Research")).toBeTruthy();
    expect(access.getByText("Covered")).toBeTruthy();
    expect(access.getByText("Folder missing")).toBeTruthy();
    expect(access.getByText("Marker missing")).toBeTruthy();
    expect(requests().at(-1)).toEqual({
      action: "folder",
      change: { folder: "Design/Research", create: true, members: "edit", people: rule.people },
    });

    await user.click(access.getByRole("button", { name: "Change" }));
    const change = within(screen.getByRole("dialog", { name: "Change folder access" }));
    await user.click(
      within(change.getByRole("radiogroup", { name: "Member level" })).getByRole("radio", {
        name: "None",
      }),
    );
    await user.click(change.getByRole("button", { name: "Save" }));
    const confirm = within(screen.getByRole("dialog", { name: "Limit access to this folder?" }));
    expect(confirm.getByText("Copies already on people's computers stay.")).toBeTruthy();
    expect(requests()).toHaveLength(2);
    await user.click(confirm.getByRole("button", { name: "Limit access" }));
    expect(await access.findByText("Members · None")).toBeTruthy();
    expect(requests().at(-1)).toEqual({
      action: "folder",
      change: { ruleId, revision: 1, members: null, people: rule.people },
    });

    await user.click(access.getByRole("button", { name: "Remove" }));
    await user.click(
      within(screen.getByRole("dialog", { name: "Remove folder access rule?" })).getByRole(
        "button",
        { name: "Remove rule" },
      ),
    );
    expect(await access.findByText("No folder access rules yet.")).toBeTruthy();
    expect(requests().at(-1)).toEqual({
      action: "folder",
      change: { ruleId, revision: 2, clear: true },
    });
  });

  it("offers to reload a stale rule without retrying the old save", async () => {
    bridge.workspaceMembers
      .mockResolvedValueOnce({ status: "ready", view: ownerView({ folderRules: [rule] }) })
      .mockRejectedValueOnce(new Error(FOLDER_RULE_CHANGED))
      .mockResolvedValueOnce({
        status: "ready",
        view: ownerView({ folderRules: [{ ...rule, revision: 2, members: "view" }] }),
      });
    const { props } = renderMembers();
    const user = userEvent.setup();
    await user.click(within(await section()).getByRole("button", { name: "Change" }));
    const dialog = within(screen.getByRole("dialog", { name: "Change folder access" }));
    await user.click(dialog.getByRole("button", { name: "Save" }));
    expect((await dialog.findByRole("alert")).textContent).toContain(
      "check the rule, and save again",
    );
    expect(dialog.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(props.onError).not.toHaveBeenCalled();
    await user.click(dialog.getByRole("button", { name: "Reload Members" }));
    expect(await screen.findByText("Members · View")).toBeTruthy();
    expect(requests().map(({ action }) => action)).toEqual(["list", "folder", "list"]);
  });

  it("chooses no folder for Enter while the folders load, and ArrowUp starts at the last", async () => {
    const listing = deferred<{ files: { path: string }[]; folders: string[] }>();
    bridge.listWorkspaceFiles.mockReturnValueOnce(listing.promise);
    bridge.workspaceMembers.mockResolvedValueOnce({ status: "ready", view: adminView() });
    renderMembers();
    const user = userEvent.setup();
    await user.click(within(await section()).getByRole("button", { name: "Add" }));
    const dialog = within(screen.getByRole("dialog", { name: "Add folder access" }));
    const field = dialog.getByLabelText("Folder path");
    await user.type(field, "Research");
    await user.keyboard("{ArrowDown}");
    await act(async () =>
      listing.resolve({ files: [], folders: ["Archive/Research", "Research/Old"] }),
    );
    expect(dialog.getByRole("listbox", { name: "Folders" })).toBeTruthy();
    expect(field.getAttribute("aria-activedescendant")).toBeNull();
    await user.keyboard("{Escape}{ArrowUp}");
    const options = within(dialog.getByRole("listbox", { name: "Folders" })).getAllByRole("option");
    expect(options.at(-1)!.textContent).toBe("Research/Old");
    expect(field.getAttribute("aria-activedescendant")).toBe(options.at(-1)!.id);
  });

  it("says when the folder list failed, and Try again loads it", async () => {
    bridge.listWorkspaceFiles.mockRejectedValueOnce(new Error("engine stopped"));
    bridge.workspaceMembers.mockResolvedValueOnce({ status: "ready", view: adminView() });
    renderMembers();
    const user = userEvent.setup();
    await user.click(within(await section()).getByRole("button", { name: "Remove marker" }));
    const dialog = within(screen.getByRole("dialog", { name: "Remove an unknown marker" }));
    const failed = await dialog.findByTestId("folder-access-folders-retry");
    expect(failed.textContent).toContain("dohc could not list this workspace's folders.");
    await user.click(within(failed).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(dialog.queryByTestId("folder-access-folders-retry")).toBeNull());
    await user.type(dialog.getByLabelText("Folder path"), "dra");
    expect(
      within(dialog.getByRole("listbox", { name: "Folders" })).getByRole("option").textContent,
    ).toBe("Drafts");
  });

  it("keeps folder rules and marker removal out of the member view", async () => {
    bridge.workspaceMembers.mockResolvedValueOnce({ status: "ready", view: memberView() });
    renderMembers();
    await screen.findByTestId("settings-members-page");
    expect(screen.queryByRole("region", { name: "Folder access" })).toBeNull();
  });
});

describe("Members page", () => {
  it("lets the owner and admins, not members, choose whether members share apps", async () => {
    renderMembers();
    const sharing = await screen.findByRole("switch", { name: "Members can share apps" });
    expect(sharing.getAttribute("aria-checked")).toBe("false");
    bridge.memberAppsList.mockResolvedValueOnce({
      apps: [],
      nextCursor: null,
      membersCanShare: true,
    });
    await userEvent.click(sharing);
    expect(bridge.memberAppSharing).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      membersCanShare: true,
    });
    await waitFor(() => expect(sharing.getAttribute("aria-checked")).toBe("true"));
    cleanup();
    bridge.workspaceMembers.mockImplementation(async () => ({
      status: "ready",
      view: memberView(),
    }));
    renderMembers({ joined: true });
    await screen.findByTestId("settings-members-page");
    expect(screen.queryByRole("switch", { name: "Members can share apps" })).toBeNull();
  });

  it("shows the owner every person with their email, invites, removed accounts, and the owner's controls", async () => {
    renderMembers();
    await screen.findByTestId("settings-members-page");
    expect(
      within(screen.getByTestId("settings-members-people"))
        .getAllByTestId("settings-members-row")
        .map((entry) => entry.dataset.memberId),
    ).toEqual(["owner", "m-ana", "m-bo"]);
    expect(within(row("owner")).getByText("You")).toBeTruthy();
    expect(row("m-bo").textContent).toContain("bo@test");
    expect(
      within(screen.getByTestId("settings-members-invites")).getByText("cy@test"),
    ).toBeTruthy();
    expect(
      within(screen.getByTestId("settings-members-removed")).getByRole("button", {
        name: "Let back in",
      }),
    ).toBeTruthy();
    expect(screen.getByTestId("settings-members-link-url").textContent).toBe(
      "https://share.test/join#secret",
    );
    expect(screen.getByTestId("settings-members-level-words").textContent).toBe(
      "Members can read and comment on files, and post in Groups.",
    );
    expect(screen.getByTestId("settings-members-end")).toBeTruthy();
    expect(screen.queryByTestId("settings-members-leave")).toBeNull();
    expect(within(row("owner")).queryByTestId("settings-members-row-menu")).toBeNull();
    expect(await openMenu("m-ana")).toEqual(["Make member", "Remove from workspace"]);
  });

  it("gives an admin no role changes and no way to remove another admin", async () => {
    bridge.workspaceMembers.mockImplementation(async () => ({
      status: "ready",
      view: adminView(),
    }));
    renderMembers();
    await screen.findByTestId("settings-members-page");
    expect(within(row("m-ana")).queryByTestId("settings-members-row-menu")).toBeNull();
    expect(await openMenu("m-bo")).toEqual(["Remove from workspace"]);
    expect(screen.getByTestId("settings-members-leave")).toBeTruthy();
    expect(screen.queryByTestId("settings-members-end")).toBeNull();
    expect(screen.getByTestId("settings-members-invite")).toBeTruthy();
  });

  it("shows a member names and roles only, the level as words, and Leave", async () => {
    bridge.workspaceMembers.mockImplementation(async () => ({
      status: "ready",
      view: memberView(),
    }));
    renderMembers();
    const page = await screen.findByTestId("settings-members-page");
    expect(page.textContent).not.toMatch(/@test/u);
    expect(screen.queryByTestId("settings-members-invite")).toBeNull();
    expect(screen.queryByTestId("settings-members-link")).toBeNull();
    expect(screen.queryByTestId("settings-members-level-control")).toBeNull();
    expect(screen.getByTestId("settings-members-level-words").textContent).toBe(
      "Members can read, comment, and edit pages and Collections.",
    );
    expect(screen.queryAllByTestId("settings-members-row-menu")).toHaveLength(0);
    expect(screen.queryByTestId("settings-members-invites")).toBeNull();
    expect(screen.getByTestId("settings-members-leave")).toBeTruthy();
  });

  it("welcomes an owner who is alone", async () => {
    bridge.workspaceMembers.mockImplementation(async () => ({
      status: "ready",
      view: ownerView({ people: [owner], inviteLink: { enabled: false, url: null } }),
    }));
    renderMembers();
    expect((await screen.findByTestId("settings-members-alone")).textContent).toContain(
      "Only you are in this workspace.",
    );
    expect(screen.queryByTestId("settings-members-link-url")).toBeNull();
    expect(screen.queryByTestId("settings-members-link-reset")).toBeNull();
  });

  it.each([
    ["signed-out", { status: status({ connected: false }) }, "Connect server"],
    [
      "not-synced",
      { status: status({ workspaceSynced: false, workspaceSyncConnected: false }) },
      "Set up sync",
    ],
    ["other-account", { status: status({ workspaceSyncConnected: false }) }, "Sync and sharing"],
    ["other-server", { status: status({ serverUrl: "https://other.test" }) }, "Sync and sharing"],
    ["expired", { signInExpired: true, onSignInAgain: vi.fn() }, "Sign in again"],
  ] as const)(
    "shows one screen whose button takes a %s workspace's next step, without asking the server",
    async (reason, facts, action) => {
      const { props } = renderMembers({ cloud: cloud(facts) });
      const gate = screen.getByTestId("settings-members-gate");
      expect(gate.dataset.reason).toBe(reason);
      expect(gate.textContent).toContain(
        "Sync this workspace with your server to see who is in it.",
      );
      expect(within(gate).getAllByRole("button")).toHaveLength(1);
      await userEvent.click(within(gate).getByRole("button", { name: action }));
      if (reason === "signed-out") expect(props.cloud!.onConnect).toHaveBeenCalled();
      else if (reason === "expired") expect(props.cloud!.onSignInAgain).toHaveBeenCalled();
      else expect(props.onOpenSync).toHaveBeenCalled();
      expect(bridge.workspaceMembers).not.toHaveBeenCalled();
    },
  );

  describe("in a joined workspace", () => {
    // A joined workspace has no sync of its own: the account that joined reaches the owner's Members.
    const joined = (overrides: Partial<CloudStatusResult> = {}) =>
      cloud({
        status: status({
          email: "bo@test",
          workspaceSynced: false,
          workspaceSyncConnected: false,
          workspaceServerUrl: undefined,
          ...overrides,
        }),
      });

    it("lists names and roles for a member, with no invite, link, or row controls", async () => {
      bridge.workspaceMembers.mockImplementation(async () => ({
        status: "ready",
        view: memberView(),
      }));
      renderMembers({ cloud: joined(), joined: true });
      const page = await screen.findByTestId("settings-members-page");
      expect(bridge.workspaceMembers).toHaveBeenCalledWith({
        workspaceId: "ws-1",
        request: { action: "list" },
      });
      expect(page.dataset.viewerRole).toBe("member");
      expect(page.textContent).not.toMatch(/@test/u);
      expect(
        within(screen.getByTestId("settings-members-people"))
          .getAllByTestId("settings-members-row")
          .map((entry) => entry.dataset.memberId),
      ).toEqual(["owner", "m-ana", "m-bo"]);
      expect(screen.queryByTestId("settings-members-invite")).toBeNull();
      expect(screen.queryByTestId("settings-members-link")).toBeNull();
      expect(screen.queryAllByTestId("settings-members-row-menu")).toHaveLength(0);
    });

    it("gives an admin Invite and Remove for members, and not for admins", async () => {
      bridge.workspaceMembers.mockImplementation(async () => ({
        status: "ready",
        view: adminView(),
      }));
      renderMembers({ cloud: joined(), joined: true });
      await screen.findByTestId("settings-members-page");
      expect(screen.getByTestId("settings-members-invite")).toBeTruthy();
      expect(within(row("m-ana")).queryByTestId("settings-members-row-menu")).toBeNull();
      expect(await openMenu("m-bo")).toEqual(["Remove from workspace"]);
    });

    it("asks a signed-out person to connect before asking the server", async () => {
      const { props } = renderMembers({ cloud: joined({ connected: false }), joined: true });
      const gate = screen.getByTestId("settings-members-gate");
      expect(gate.dataset.reason).toBe("signed-out");
      expect(gate.textContent).toContain("Connect your server to see who is in this workspace.");
      await userEvent.click(within(gate).getByRole("button", { name: "Connect server" }));
      expect(props.cloud!.onConnect).toHaveBeenCalled();
      expect(bridge.workspaceMembers).not.toHaveBeenCalled();
    });

    it("names the signed-in account and offers Switch account, with no Try again, before asking the server", async () => {
      const { props } = renderMembers({
        cloud: joined({ joinedBySignedInAccount: false }),
        joined: true,
      });
      const gate = screen.getByTestId("settings-members-gate");
      expect(gate.dataset.reason).toBe("other-account");
      // dohc keeps only the joined account's id, so it names the account signed in now.
      expect(gate.textContent).toBe(
        "This computer is signed in as bo@test, not the account the owner invited.Switch account",
      );
      // The cause is an account, not the connection.
      expect(gate.querySelector("svg")?.getAttribute("class")).toContain("lucide-user");
      expect(within(gate).queryByRole("button", { name: "Try again" })).toBeNull();
      await userEvent.click(within(gate).getByRole("button", { name: "Switch account" }));
      expect(props.onOpenSync).toHaveBeenCalled();
      expect(bridge.workspaceMembers).not.toHaveBeenCalled();
      expect(membersGate(joined({ joinedBySignedInAccount: true }), true).kind).toBe("ready");
    });

    it("asks to sign in again when the server stopped accepting this computer's sign-in", () => {
      expect(membersGate(joined(), true).kind).toBe("ready");
      expect(membersGate(cloud({ ...joined(), signInExpired: true }), true).kind).toBe("expired");
      expect(membersGate(joined(), false).kind).toBe("not-synced");
    });
  });

  it("loads a paused workspace, which keeps its place on the server", () => {
    expect(
      membersGate(
        cloud({
          status: status({
            workspaceSynced: false,
            workspaceSyncConnected: false,
            syncPause: { atMs: 1, author: { kind: "person", personId: "p-owner", self: true } },
          }),
        }),
      ).kind,
    ).toBe("ready");
  });

  it("waits on the server connection, and reads it again from a failed read", async () => {
    renderMembers({ cloud: cloud({ status: null }) });
    expect(screen.getByTestId("settings-members-checking")).toBeTruthy();
    cleanup();
    const unreadable = cloud({ status: null, unreadable: true });
    renderMembers({ cloud: unreadable });
    await userEvent.click(
      within(screen.getByTestId("settings-members-unreadable")).getByRole("button", {
        name: "Try again",
      }),
    );
    expect(unreadable.onChanged).toHaveBeenCalled();
  });

  it("drops a list that answers after the window changed workspaces or accounts", async () => {
    const late = deferred<MembersResult>();
    bridge.workspaceMembers.mockReturnValueOnce(late.promise);
    const { rerender } = renderMembers();
    expect(screen.getByTestId("settings-members-loading")).toBeTruthy();
    const next = deferred<MembersResult>();
    bridge.workspaceMembers.mockReturnValueOnce(next.promise);
    rerender({ workspaceId: "ws-2" });
    await act(async () => late.resolve({ status: "ready", view: ownerView() }));
    expect(screen.queryByTestId("settings-members-page")).toBeNull();
    expect(bridge.workspaceMembers.mock.calls.map(([payload]) => payload.workspaceId)).toEqual([
      "ws-1",
      "ws-2",
    ]);

    const afterSwitch = deferred<MembersResult>();
    bridge.workspaceMembers.mockReturnValueOnce(afterSwitch.promise);
    rerender({ workspaceId: "ws-2", cloud: cloud({ status: status({ email: "bo@test" }) }) });
    await act(async () =>
      next.resolve({ status: "ready", view: ownerView({ workspaceId: "ws-2" }) }),
    );
    expect(screen.queryByTestId("settings-members-page")).toBeNull();
    await act(async () => afterSwitch.resolve({ status: "ready", view: memberView() }));
    expect((await screen.findByTestId("settings-members-page")).dataset.viewerRole).toBe("member");
  });

  it("drops a change's answer and its failure once the account changed", async () => {
    const { rerender, props } = renderMembers();
    await screen.findByTestId("settings-members-page");
    const answer = deferred<MembersResult>();
    bridge.workspaceMembers.mockReturnValueOnce(answer.promise);
    await makeAdmin("m-bo");
    bridge.workspaceMembers.mockImplementation(async () => ({
      status: "ready",
      view: memberView(),
    }));
    rerender({ cloud: cloud({ status: status({ email: "bo@test" }) }) });
    await screen.findByText("Leave this workspace");
    await act(async () => answer.reject(new Error("dohc could not change this person's role.")));
    expect(props.onError).not.toHaveBeenCalled();
    expect(screen.getByTestId("settings-members-page").dataset.viewerRole).toBe("member");
  });

  it("runs one change at a time: every control waits, and only the control that started it shows it running", async () => {
    renderMembers();
    await screen.findByTestId("settings-members-page");
    const answer = deferred<MembersResult>();
    bridge.workspaceMembers.mockReturnValueOnce(answer.promise);
    await makeAdmin("m-bo");
    expect(requests().at(-1)).toEqual({ action: "role", person: "m-bo", role: "admin" });
    expect(within(row("m-bo")).getByTestId("settings-members-row-busy")).toBeTruthy();
    expect(row("m-bo").getAttribute("aria-busy")).toBe("true");
    expect(row("m-ana").getAttribute("aria-busy")).toBeNull();
    const waiting = () =>
      [
        within(row("m-ana")).getByTestId("settings-members-row-menu"),
        within(row("m-cy")).getByTestId("settings-members-row-menu"),
        within(row("m-dee")).getByRole("button", { name: "Let back in" }),
        screen.getByRole("switch", { name: "Invite link" }),
        screen.getByTestId("settings-members-link-reset"),
        ...screen.getAllByRole("radio"),
        screen.getByTestId("settings-members-invite-send"),
        screen.getByTestId("settings-members-end-open"),
      ].map(
        (control) =>
          (control as HTMLButtonElement).disabled ||
          control.getAttribute("aria-disabled") === "true",
      );
    expect(waiting().every(Boolean)).toBe(true);
    expect(screen.queryByTestId("settings-members-level-busy")).toBeNull();
    // A control pressed meanwhile sends nothing.
    await userEvent.click(screen.getByRole("radio", { name: "Edit" }));
    expect(requests()).toEqual([
      { action: "list" },
      { action: "role", person: "m-bo", role: "admin" },
    ]);

    await act(async () =>
      answer.resolve({
        status: "ready",
        view: ownerView({ people: [owner, ana, { ...bo, role: "admin" }, cy, dee] }),
      }),
    );
    expect(within(row("m-bo")).queryByTestId("settings-members-row-busy")).toBeNull();
    expect(within(row("m-bo")).getByTestId("settings-members-role").textContent).toBe("Admin");
    expect(waiting().some(Boolean)).toBe(false);
  });

  it("shows the view a change answers, without reading the page again", async () => {
    renderMembers();
    await screen.findByTestId("settings-members-page");
    bridge.workspaceMembers.mockResolvedValueOnce({
      status: "ready",
      view: ownerView({ memberLevel: "edit", inviteLink: { enabled: false, url: null } }),
    });
    await userEvent.click(screen.getByRole("radio", { name: "Edit" }));
    // The answer also shows a change made elsewhere: the link went off.
    await vi.waitFor(() =>
      expect(screen.getByRole("switch", { name: "Invite link" }).getAttribute("aria-checked")).toBe(
        "false",
      ),
    );
    expect(screen.getByTestId("settings-members-level-words").textContent).toBe(LEVEL_WORDS.edit);
    expect(requests()).toEqual([{ action: "list" }, { action: "level", level: "edit" }]);
  });

  it("frees the controls when a change from an earlier visit to this workspace answers late", async () => {
    const linkOff = { inviteLink: { enabled: false, url: null } };
    bridge.workspaceMembers.mockImplementation(async () => ({
      status: "ready",
      view: ownerView(linkOff),
    }));
    const { rerender } = renderMembers();
    await screen.findByTestId("settings-members-page");
    const old = deferred<MembersResult>();
    bridge.workspaceMembers.mockReturnValueOnce(old.promise);
    await userEvent.click(screen.getByRole("switch", { name: "Invite link" }));
    rerender({ workspaceId: "ws-2" });
    await screen.findByTestId("settings-members-page");
    rerender({ workspaceId: "ws-1" });
    await screen.findByTestId("settings-members-page");
    // The earlier visit's change no longer holds the switch or its value.
    const linkSwitch = screen.getByRole("switch", { name: "Invite link" });
    expect(linkSwitch.getAttribute("aria-checked")).toBe("false");
    expect((linkSwitch as HTMLButtonElement).disabled).toBe(false);
    const level = deferred<MembersResult>();
    bridge.workspaceMembers.mockReturnValueOnce(level.promise);
    await userEvent.click(screen.getByRole("radio", { name: "Edit" }));
    // The old change answering does not free the new one's controls or paint.
    await act(async () => old.resolve({ status: "ready", view: ownerView() }));
    expect(
      (screen.getByRole("switch", { name: "Invite link" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.queryByTestId("settings-members-link-url")).toBeNull();
    await act(async () =>
      level.resolve({ status: "ready", view: ownerView({ ...linkOff, memberLevel: "edit" }) }),
    );
    expect(
      (screen.getByRole("switch", { name: "Invite link" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(screen.getByTestId("settings-members-level-words").textContent).toBe(LEVEL_WORDS.edit);
  });

  it("warns that copies stay before removing someone, and removes only on confirm", async () => {
    renderMembers();
    await screen.findByTestId("settings-members-page");
    await openMenu("m-bo");
    await userEvent.click(
      screen.getByRole("menuitem", { hidden: true, name: "Remove from workspace" }),
    );
    const dialog = screen.getByTestId("settings-members-confirm-remove");
    expect(dialog.textContent).toContain("Remove Bo from Community?");
    expect(dialog.textContent).toContain("Copies already on their computers stay with them.");
    expect(dialog.textContent).toContain("Direct messages with them stay open.");
    await userEvent.click(screen.getByTestId("settings-members-confirm-cancel"));
    expect(requests()).toEqual([{ action: "list" }]);
    await openMenu("m-bo");
    await userEvent.click(
      screen.getByRole("menuitem", { hidden: true, name: "Remove from workspace" }),
    );
    await userEvent.click(screen.getByTestId("settings-members-confirm"));
    expect(requests().at(-1)).toEqual({ action: "remove", person: "m-bo" });
  });

  it("says existing members stay before resetting the link", async () => {
    renderMembers();
    await userEvent.click(await screen.findByTestId("settings-members-link-reset"));
    expect(screen.getByTestId("settings-members-confirm-reset").textContent).toContain(
      "People who already joined stay.",
    );
    await userEvent.click(screen.getByTestId("settings-members-confirm"));
    expect(requests().at(-1)).toEqual({ action: "link", change: "reset" });
  });

  it("turns the link off and lets a removed account back in without asking", async () => {
    renderMembers();
    await userEvent.click(await screen.findByRole("switch", { name: "Invite link" }));
    expect(requests().at(-1)).toEqual({ action: "link", change: "turn-off" });
    await userEvent.click(within(row("m-dee")).getByRole("button", { name: "Let back in" }));
    expect(requests().at(-1)).toEqual({ action: "letBackIn", person: "m-dee" });
  });

  it("says dohc emails the invite, then names the invited address and how that person gets in", async () => {
    bridge.workspaceMembers.mockImplementation(async ({ request }) => ({
      status: "ready",
      ...(request.action === "invite" ? { invitation: { invitationEmail: "sent" as const } } : {}),
      view:
        request.action === "invite"
          ? ownerView({
              people: [
                owner,
                ana,
                bo,
                cy,
                dee,
                person({
                  memberId: "m-eve",
                  state: "invited",
                  email: "eve@test",
                  joinedAtMs: null,
                }),
              ],
            })
          : ownerView(),
    }));
    renderMembers();
    await screen.findByTestId("settings-members-page");
    await userEvent.type(screen.getByTestId("settings-members-invite-email"), "eve@test{Enter}");
    const sent = await screen.findByTestId("settings-members-invite-sent");
    expect(
      within(screen.getByTestId("settings-members-invite")).getByText(
        /^dohc emails them an invitation when your server sends email\. /u,
      ),
    ).toBeTruthy();
    expect(sent.textContent).toContain(
      "Emailed the invitation to eve@test. Once they sign in with this address, the workspace shows in their Sharing",
    );
    expect(sent.textContent).not.toContain("invite link");
    expect(sent.closest('[role="status"]')).not.toBeNull();
    // An email invite never offers to turn on the open invite link.
    expect(screen.queryByRole("button", { name: "Turn on invite link" })).toBeNull();
    expect(screen.queryByTestId("settings-members-invite-sent-copy")).toBeNull();
    expect(within(row("m-eve")).getByText(/^Joins when they sign in · Invited /u)).toBeTruthy();
  });

  it.each([
    [
      { invitationEmail: "unavailable" as const },
      "Invited eve@test. This server does not send email. Tell them to sign in to dohc with this address",
    ],
    [
      { invitationEmail: "recent" as const },
      "eve@test already has an invite. Sent recently. Wait a minute before trying again.",
    ],
    [
      {
        invitationEmail: "limit" as const,
        invitationEmailLimit: { limit: 50, windowHours: 24, sent: 50 },
      },
      "Invited eve@test. No email sent: 50 of 50 invitation emails used in the last 24 hours. Tell them",
    ],
  ])("says what became of the invite's email: %o", async (invitation, words) => {
    const { props } = renderMembers();
    await screen.findByTestId("settings-members-page");
    bridge.workspaceMembers.mockResolvedValueOnce({
      status: "ready",
      view: ownerView(),
      invitation,
    });
    await userEvent.type(screen.getByTestId("settings-members-invite-email"), "eve@test{Enter}");
    expect((await screen.findByTestId("settings-members-invite-sent")).textContent).toContain(
      words,
    );
    expect(props.onError).not.toHaveBeenCalled();
    // A recent attempt may have failed, so it leaves a failure notice standing.
    if (invitation.invitationEmail === "recent")
      expect(props.onClearError).not.toHaveBeenCalledWith(
        "settings-members:ws-1:invite-email:eve@test",
      );
    else
      expect(props.onClearError).toHaveBeenCalledWith(
        "settings-members:ws-1:invite-email:eve@test",
      );
  });

  const eve = person({ memberId: "m-eve", state: "invited", email: "eve@test", joinedAtMs: null });
  const withEve = () => ownerView({ people: [owner, ana, bo, cy, dee, eve] });

  it("reports an invite whose email failed, and Try again invites the same address again", async () => {
    const { props } = renderMembers();
    await screen.findByTestId("settings-members-page");
    const failed = {
      status: "ready" as const,
      view: withEve(),
      invitation: { invitationEmail: "failed" as const },
    };
    bridge.workspaceMembers.mockResolvedValueOnce(failed);
    await userEvent.type(screen.getByTestId("settings-members-invite-email"), "Eve@test{Enter}");
    const shown = await screen.findByTestId("settings-members-invite-email-failed");
    expect(shown.textContent).toContain(
      "Invited Eve@test, but dohc could not email them the invitation.",
    );
    const onError = vi.mocked(props.onError!);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    const [message, , retry, , identity] = onError.mock.calls[0]!;
    expect(message).toBe("dohc could not email Eve@test their invitation.");
    expect(identity).toBe("settings-members:ws-1:invite-email:eve@test");

    bridge.workspaceMembers.mockResolvedValueOnce(failed);
    await userEvent.click(within(shown).getByRole("button", { name: "Try again" }));
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
    expect(requests().at(-1)).toEqual({ action: "invite", email: "Eve@test" });

    // Notices' Try again checks the invite still stands, then invites again.
    bridge.workspaceMembers.mockResolvedValueOnce({ status: "ready", view: withEve() });
    bridge.workspaceMembers.mockResolvedValueOnce({
      ...failed,
      invitation: { invitationEmail: "sent" },
    });
    await act(async () => retry!());
    expect(requests().at(-1)).toEqual({ action: "invite", email: "Eve@test" });
    expect((await screen.findByTestId("settings-members-invite-sent")).textContent).toContain(
      "Emailed the invitation to Eve@test.",
    );
    expect(props.onClearError).toHaveBeenCalledWith("settings-members:ws-1:invite-email:eve@test");
  });

  it("keeps a failed email's Try again working after Settings closes", async () => {
    const { props, view } = renderMembers();
    await screen.findByTestId("settings-members-page");
    bridge.workspaceMembers.mockResolvedValueOnce({
      status: "ready",
      view: withEve(),
      invitation: { invitationEmail: "failed" },
    });
    await userEvent.type(screen.getByTestId("settings-members-invite-email"), "eve@test{Enter}");
    const onError = vi.mocked(props.onError!);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    view.unmount();

    bridge.workspaceMembers.mockResolvedValueOnce({ status: "ready", view: withEve() });
    bridge.workspaceMembers.mockResolvedValueOnce({
      status: "ready",
      view: withEve(),
      invitation: { invitationEmail: "failed" },
    });
    await act(async () => onError.mock.calls[0]![2]!());
    expect(requests().slice(-2)).toEqual([
      { action: "list" },
      { action: "invite", email: "eve@test" },
    ]);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(2));

    // When the list can't be read, the notice comes back and nothing is invited.
    bridge.workspaceMembers.mockRejectedValueOnce(new Error("offline"));
    await act(async () => onError.mock.calls[1]![2]!());
    expect(requests().at(-1)).toEqual({ action: "list" });
    expect(onError).toHaveBeenCalledTimes(3);

    // Once the invite is gone, Try again invites no one.
    bridge.workspaceMembers.mockResolvedValueOnce({ status: "ready", view: ownerView() });
    await act(async () => onError.mock.calls[2]![2]!());
    expect(requests().at(-1)).toEqual({ action: "list" });
    expect(onError).toHaveBeenCalledTimes(3);
  });

  it("keeps a failed email failed when Try again comes too soon", async () => {
    const { props } = renderMembers();
    await screen.findByTestId("settings-members-page");
    bridge.workspaceMembers.mockResolvedValueOnce({
      status: "ready",
      view: withEve(),
      invitation: { invitationEmail: "failed" },
    });
    await userEvent.type(screen.getByTestId("settings-members-invite-email"), "eve@test{Enter}");
    const shown = await screen.findByTestId("settings-members-invite-email-failed");
    const onError = vi.mocked(props.onError!);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));

    bridge.workspaceMembers.mockResolvedValueOnce({
      status: "ready",
      view: withEve(),
      invitation: { invitationEmail: "recent" },
    });
    await userEvent.click(within(shown).getByRole("button", { name: "Try again" }));
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(2));
    expect(String(onError.mock.calls[1]![1])).toContain("No email went out.");
    expect(await screen.findByTestId("settings-members-invite-email-failed")).toBeTruthy();
    expect(props.onClearError).not.toHaveBeenCalledWith(
      "settings-members:ws-1:invite-email:eve@test",
    );
  });

  it("takes back a failed email's notice and Try again when the invite is removed", async () => {
    const { props } = renderMembers();
    await screen.findByTestId("settings-members-page");
    bridge.workspaceMembers.mockResolvedValueOnce({
      status: "ready",
      view: withEve(),
      invitation: { invitationEmail: "failed" },
    });
    await userEvent.type(screen.getByTestId("settings-members-invite-email"), "eve@test{Enter}");
    await screen.findByTestId("settings-members-invite-email-failed");
    expect(props.onClearError).not.toHaveBeenCalledWith(
      "settings-members:ws-1:invite-email:eve@test",
    );

    bridge.workspaceMembers.mockResolvedValueOnce({ status: "ready", view: ownerView() });
    await openMenu("m-eve");
    await userEvent.click(screen.getByRole("menuitem", { hidden: true, name: "Remove invite" }));
    await vi.waitFor(() =>
      expect(props.onClearError).toHaveBeenCalledWith(
        "settings-members:ws-1:invite-email:eve@test",
      ),
    );
    expect(screen.queryByTestId("settings-members-invite-email-failed")).toBeNull();
  });

  it("takes back a failed email's notice when the invite is removed after Settings reopens", async () => {
    const first = renderMembers();
    await screen.findByTestId("settings-members-page");
    bridge.workspaceMembers.mockResolvedValueOnce({
      status: "ready",
      view: withEve(),
      invitation: { invitationEmail: "failed" },
    });
    await userEvent.type(screen.getByTestId("settings-members-invite-email"), "eve@test{Enter}");
    await vi.waitFor(() => expect(first.props.onError).toHaveBeenCalledTimes(1));
    first.view.unmount();

    bridge.workspaceMembers.mockResolvedValueOnce({ status: "ready", view: withEve() });
    const { props } = renderMembers();
    await screen.findByTestId("settings-members-page");
    bridge.workspaceMembers.mockResolvedValueOnce({ status: "ready", view: ownerView() });
    await openMenu("m-eve");
    await userEvent.click(screen.getByRole("menuitem", { hidden: true, name: "Remove invite" }));
    await vi.waitFor(() =>
      expect(props.onClearError).toHaveBeenCalledWith(
        "settings-members:ws-1:invite-email:eve@test",
      ),
    );
  });

  it("drops a failed email's Try again when the workspace changes while it checks the invite", async () => {
    const { props, rerender } = renderMembers();
    await screen.findByTestId("settings-members-page");
    bridge.workspaceMembers.mockResolvedValueOnce({
      status: "ready",
      view: withEve(),
      invitation: { invitationEmail: "failed" },
    });
    await userEvent.type(screen.getByTestId("settings-members-invite-email"), "eve@test{Enter}");
    const onError = vi.mocked(props.onError!);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));

    const listed = deferred<MembersResult>();
    bridge.workspaceMembers.mockReturnValueOnce(listed.promise);
    let retried: Promise<void> | undefined;
    act(() => {
      retried = onError.mock.calls[0]![2]!() as Promise<void>;
    });
    rerender({ workspaceId: "ws-2" });
    await act(async () => {
      listed.resolve({ status: "ready", view: withEve() });
      await retried;
    });
    expect(requests().filter((request) => request.action === "invite")).toHaveLength(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("resends an invite from its row", async () => {
    renderMembers();
    await screen.findByTestId("settings-members-page");
    expect(await openMenu("m-cy")).toEqual(["Resend invitation", "Remove invite"]);
    bridge.workspaceMembers.mockResolvedValueOnce({
      status: "ready",
      view: ownerView(),
      invitation: { invitationEmail: "sent" },
    });
    await userEvent.click(
      screen.getByRole("menuitem", { hidden: true, name: "Resend invitation" }),
    );
    expect(requests().at(-1)).toEqual({ action: "invite", email: "cy@test" });
    expect((await screen.findByTestId("settings-members-invite-sent")).textContent).toContain(
      "Emailed the invitation to cy@test.",
    );
  });

  it("keeps an address typed while the invite runs", async () => {
    renderMembers();
    await screen.findByTestId("settings-members-page");
    const answer = deferred<MembersResult>();
    bridge.workspaceMembers.mockReturnValueOnce(answer.promise);
    const field = screen.getByTestId("settings-members-invite-email") as HTMLInputElement;
    await userEvent.type(field, "eve@test{Enter}");
    await userEvent.clear(field);
    await userEvent.type(field, "fay@test");
    await act(async () => answer.resolve({ status: "ready", view: ownerView() }));
    expect(field.value).toBe("fay@test");
    expect((await screen.findByTestId("settings-members-invite-sent")).textContent).toContain(
      "eve@test",
    );
  });

  it("checks the email when Invite is pressed, then invites and clears the field", async () => {
    renderMembers();
    await screen.findByTestId("settings-members-page");
    const field = screen.getByTestId("settings-members-invite-email");
    await userEvent.click(screen.getByTestId("settings-members-invite-send"));
    expect(screen.getByTestId("settings-members-invite-error").textContent).toBe(
      "Enter an email address.",
    );
    expect(document.activeElement).toBe(field);
    await userEvent.type(field, "BO@test{Enter}");
    expect(screen.getByTestId("settings-members-invite-error").textContent).toBe(
      "BO@test is already in this workspace.",
    );
    await userEvent.clear(field);
    await userEvent.type(field, " eve@test {Enter}");
    expect(requests().at(-1)).toEqual({ action: "invite", email: "eve@test" });
    expect((field as HTMLInputElement).value).toBe("");
    expect(screen.queryByTestId("settings-members-invite-error")).toBeNull();
  });

  it("reports a failed change with Try again under its own identity, keeps the typed email, and a later success takes it back", async () => {
    const { props } = renderMembers();
    await screen.findByTestId("settings-members-page");
    bridge.workspaceMembers.mockRejectedValueOnce(
      new Error(
        "dohc could not send the invite because the server is busy. Try again in a minute.",
      ),
    );
    const field = screen.getByTestId("settings-members-invite-email");
    await userEvent.type(field, "eve@test{Enter}");
    const onError = vi.mocked(props.onError!);
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    const [message, , retry, , identity] = onError.mock.calls[0]!;
    expect(message).toBe(
      "dohc could not send the invite because the server is busy. Try again in a minute.",
    );
    expect(identity).toBe("settings-members:ws-1:invite");
    expect((field as HTMLInputElement).value).toBe("eve@test");
    await act(async () => retry!());
    expect(requests().at(-1)).toEqual({ action: "invite", email: "eve@test" });
    expect(props.onClearError).toHaveBeenCalledWith("settings-members:ws-1:invite");
  });

  it("brings a failed change's notice back when its Try again comes while another change runs", async () => {
    const { props } = renderMembers();
    await screen.findByTestId("settings-members-page");
    bridge.workspaceMembers.mockRejectedValueOnce(new Error("dohc could not send the invite."));
    await userEvent.type(screen.getByTestId("settings-members-invite-email"), "eve@test{Enter}");
    const onError = vi.mocked(props.onError!);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    const retry = onError.mock.calls[0]![2]!;
    const answer = deferred<MembersResult>();
    bridge.workspaceMembers.mockReturnValueOnce(answer.promise);
    await makeAdmin("m-bo");
    await act(async () => retry());
    expect(requests().filter((request) => request.action === "invite")).toHaveLength(1);
    expect(onError).toHaveBeenCalledTimes(2);
    expect(onError.mock.calls[1]![4]).toBe("settings-members:ws-1:invite");
    await act(async () => answer.resolve({ status: "ready", view: ownerView() }));
  });

  it("shows a failed list in place with Try again, and the cause in a notice", async () => {
    bridge.workspaceMembers.mockRejectedValueOnce(
      new Error("dohc could not reach your server. Check your connection."),
    );
    const { props } = renderMembers();
    const failed = await screen.findByTestId("settings-members-failed");
    // The line says what failed; the cause is the notice's.
    expect(within(failed).getByText("dohc could not load Members.")).toBeTruthy();
    expect(failed.textContent).not.toContain("reach");
    expect(props.onError).toHaveBeenCalledWith(
      "dohc could not reach your server. Check your connection.",
      expect.any(Error),
      expect.any(Function),
      undefined,
      "settings-members:ws-1",
    );
    await userEvent.click(within(failed).getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("settings-members-page")).toBeTruthy();
    expect(props.onClearError).toHaveBeenCalledWith("settings-members:ws-1");
  });

  // One outage, one notice: the title bar's report covers it.
  it("shows a failed list only in place while the title bar names the server", async () => {
    bridge.workspaceMembers.mockRejectedValueOnce(
      new Error("dohc could not reach your server. Check your connection."),
    );
    const { props } = renderMembers({ serverNamed: true });
    const failed = await screen.findByTestId("settings-members-failed");
    expect(failed.textContent).toContain("dohc could not load Members.");
    expect(within(failed).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(props.onError).not.toHaveBeenCalled();
  });

  it("takes back a failed change once the title bar names the server, and files none while it does", async () => {
    const { props, rerender } = renderMembers();
    await screen.findByTestId("settings-members-page");
    const away = () => new Error("dohc could not reach your server. Check your connection.");
    bridge.workspaceMembers.mockRejectedValueOnce(away());
    await userEvent.click(screen.getByRole("radio", { name: "Edit" }));
    await vi.waitFor(() => expect(props.onError).toHaveBeenCalledTimes(1));
    expect(props.onClearError).not.toHaveBeenCalledWith("settings-members:ws-1:level");
    rerender({ serverNamed: true });
    expect(props.onClearError).toHaveBeenCalledWith("settings-members:ws-1:level");
    bridge.workspaceMembers.mockRejectedValueOnce(away());
    await userEvent.click(screen.getByRole("radio", { name: "Edit" }));
    await vi.waitFor(() => expect(requests()).toHaveLength(3));
    await act(async () => undefined);
    expect(props.onError).toHaveBeenCalledTimes(1);
  });

  it("says in plain words when the server does not list this account, and offers Sync and sharing", async () => {
    bridge.workspaceMembers.mockResolvedValueOnce({ status: "refused" });
    const { props } = renderMembers();
    const refused = await screen.findByTestId("settings-members-refused");
    expect(refused.textContent).toContain(
      "This account is not in this workspace anymore, or cannot see who is in it.",
    );
    await userEvent.click(within(refused).getByRole("button", { name: "Sync and sharing" }));
    expect(props.onOpenSync).toHaveBeenCalled();
  });

  it("leaves after a warning, then says so", async () => {
    bridge.workspaceMembers.mockImplementation(async ({ request }) =>
      request.action === "leave" ? { status: "done" } : { status: "ready", view: memberView() },
    );
    renderMembers();
    await userEvent.click(await screen.findByTestId("settings-members-leave-open"));
    expect(screen.getByTestId("settings-members-confirm-leave").textContent).toContain(
      "Leave Community?",
    );
    await userEvent.click(screen.getByTestId("settings-members-confirm"));
    expect((await screen.findByTestId("settings-members-left")).textContent).toBe(
      "You left Community.",
    );
  });

  it("ends membership after saying it cannot be undone, then says it ended over the owner alone", async () => {
    // End answers the owner alone, with the link off.
    const after = ownerView({
      workspaceName: "Community",
      people: [owner],
      inviteLink: { enabled: false, url: null },
    });
    bridge.workspaceMembers.mockImplementation(async ({ request }) => ({
      status: "ready",
      view: request.action === "list" ? ownerView() : after,
    }));
    const { props } = renderMembers();
    await userEvent.click(await screen.findByTestId("settings-members-end-open"));
    const confirm = screen.getByTestId("settings-members-confirm-end").textContent;
    expect(confirm).toContain("the list of people, including Removed, is deleted.");
    expect(confirm).toContain("This cannot be undone. To bring people back, invite them again.");
    await userEvent.click(screen.getByTestId("settings-members-confirm"));
    const notice = await screen.findByTestId("settings-members-ended");
    expect(notice.textContent).toContain("Membership ended");
    expect(notice.textContent).toContain("invite them by email or turn on the invite link.");
    expect(document.activeElement).toBe(notice);
    await vi.waitFor(() =>
      expect(
        within(screen.getByTestId("settings-members-people")).getAllByTestId(
          "settings-members-row",
        ),
      ).toHaveLength(1),
    );
    expect(requests()).toEqual([{ action: "list" }, { action: "end" }]);
    expect(screen.queryByTestId("settings-members-end")).toBeNull();
    expect(screen.queryByTestId("settings-members-alone")).toBeNull();
    expect(props.onError).not.toHaveBeenCalled();

    // The next change takes the notice down.
    await userEvent.type(screen.getByTestId("settings-members-invite-email"), "eve@test{Enter}");
    await vi.waitFor(() => expect(screen.queryByTestId("settings-members-ended")).toBeNull());
  });

  it("offers End membership only when someone else, an invite, or a removed account is listed", async () => {
    bridge.workspaceMembers.mockImplementation(async () => ({
      status: "ready",
      view: ownerView({ people: [owner] }),
    }));
    renderMembers();
    await screen.findByTestId("settings-members-alone");
    expect(screen.queryByTestId("settings-members-end")).toBeNull();
    // With nothing to end or leave, no empty section is left behind.
    expect(
      [...screen.getByTestId("settings-members-page").querySelectorAll("section")].filter(
        (section) => !section.textContent?.trim(),
      ),
    ).toEqual([]);
    cleanup();
    for (const people of [
      [owner, cy],
      [owner, dee],
    ]) {
      bridge.workspaceMembers.mockImplementation(async () => ({
        status: "ready",
        view: ownerView({ people }),
      }));
      renderMembers();
      expect(await screen.findByTestId("settings-members-end")).toBeTruthy();
      cleanup();
    }
  });

  it("asks before making someone an admin, saying what admins can do", async () => {
    renderMembers();
    await screen.findByTestId("settings-members-page");
    await openMenu("m-bo");
    await userEvent.click(screen.getByRole("menuitem", { hidden: true, name: "Make admin" }));
    const dialog = screen.getByTestId("settings-members-confirm-admin");
    expect(dialog.textContent).toContain("Make Bo an admin?");
    expect(dialog.textContent).toContain(
      "Admins can invite and remove members, see their emails, and change the invite link, member level, folder access, and Group access.",
    );
    await userEvent.click(screen.getByTestId("settings-members-confirm-cancel"));
    expect(requests()).toEqual([{ action: "list" }]);
    await makeAdmin("m-bo");
    expect(requests().at(-1)).toEqual({ action: "role", person: "m-bo", role: "admin" });
  });

  // Members open the workspace now, so no row says they cannot.
  it("states the member level with no limit, and a member only the level in words", async () => {
    renderMembers();
    expect(
      within(await screen.findByTestId("settings-members-level")).getByText("Member level"),
    ).toBeTruthy();
    expect(screen.queryByTestId("settings-members-limit")).toBeNull();
    cleanup();
    bridge.workspaceMembers.mockImplementation(async () => ({
      status: "ready",
      view: adminView(),
    }));
    renderMembers();
    expect(
      within(await screen.findByTestId("settings-members-level")).getByText("Member level"),
    ).toBeTruthy();
    expect(screen.queryByTestId("settings-members-limit")).toBeNull();
    cleanup();
    bridge.workspaceMembers.mockImplementation(async () => ({
      status: "ready",
      view: memberView(),
    }));
    renderMembers();
    const level = within(await screen.findByTestId("settings-members-level"));
    expect(level.getByText("What members can do")).toBeTruthy();
    // No bare level word sits where a control would.
    expect(level.queryByText("Edit")).toBeNull();
    expect(screen.queryByTestId("settings-members-limit")).toBeNull();
  });

  it("shows the level spinner without taking room from the control", async () => {
    renderMembers();
    await screen.findByTestId("settings-members-page");
    const control = screen.getByTestId("settings-members-level-control");
    // Nothing sits before the control while idle, so it lines up with the words when it wraps.
    expect(control.previousElementSibling).toBeNull();
    const holder = control.parentElement;
    const answer = deferred<MembersResult>();
    bridge.workspaceMembers.mockReturnValueOnce(answer.promise);
    await userEvent.click(screen.getByRole("radio", { name: "Edit" }));
    const spinner = screen.getByTestId("settings-members-level-busy");
    expect(spinner.getAttribute("class")).toContain("absolute");
    expect(spinner.parentElement).toBe(holder);
    expect(screen.getByTestId("settings-members-level-control").parentElement).toBe(holder);
    await act(async () =>
      answer.resolve({ status: "ready", view: ownerView({ memberLevel: "edit" }) }),
    );
  });

  it("filters a long list by name or email", async () => {
    const many = Array.from({ length: 12 }, (_, index) =>
      person({ memberId: `m-${index}`, name: `Person ${index}`, email: `p${index}@test` }),
    );
    bridge.workspaceMembers.mockImplementation(async () => ({
      status: "ready",
      view: ownerView({ people: [owner, ...many] }),
    }));
    renderMembers();
    await userEvent.type(await screen.findByTestId("settings-members-filter"), "p11@");
    await vi.waitFor(() =>
      expect(
        within(screen.getByTestId("settings-members-people")).getAllByTestId(
          "settings-members-row",
        ),
      ).toHaveLength(1),
    );
    expect(within(screen.getByTestId("settings-members-people")).getByText("13")).toBeTruthy();
    await userEvent.clear(screen.getByTestId("settings-members-filter"));
    await userEvent.type(screen.getByTestId("settings-members-filter"), "nobody");
    expect((await screen.findByTestId("settings-members-no-match")).textContent).toBe(
      'No one matches "nobody".',
    );
  });
});
