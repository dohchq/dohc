// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type WorkspaceMembersView,
  type WorkspacePerson,
} from "@dohc/security-contract/workspace-members";
import type { MembersRequest, MembersResult } from "@dohc/cli/members";
import type { CloudStatusResult } from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import type { CloudSettings } from "./CloudSyncSettings";
import type { ReactNode } from "react";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { MembersSettings } from "./MembersSettings";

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
  it("keeps folder rules and marker removal out of the member view", async () => {
    bridge.workspaceMembers.mockResolvedValueOnce({ status: "ready", view: memberView() });
    renderMembers();
    await screen.findByTestId("settings-members-page");
    expect(screen.queryByRole("region", { name: "Folder access" })).toBeNull();
  });
});

describe("Members page", () => {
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
});
