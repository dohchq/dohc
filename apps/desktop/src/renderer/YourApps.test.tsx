// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { NoticeRow } from "../ipc/bridgeContract";
import type {
  OwnerAppPublicationRequest,
  OwnerAppPublicationResult,
} from "../ipc/ownerAppPublicationContract";
import { YourApps } from "./YourApps";
import { WorkspaceSessionProvider } from "./workspace/workspaceSession";

type Checked = Extract<OwnerAppPublicationResult, { kind: "localChecked" }>;
const SOURCE = "b".repeat(64);
const DIGEST = "a".repeat(64);
const OPENS = "http://127.0.0.1:4100/#handoff";
const stock = {
  kind: "dataset" as const,
  name: "Stock",
  datasetId: "00000000-0000-4000-8000-000000000001",
  revision: 1,
  revisionSha256: DIGEST,
  operationIds: ["00000000-0000-4000-8000-000000000002"],
  operations: [
    {
      operationId: "00000000-0000-4000-8000-000000000002",
      name: "readStock",
      access: "helper" as const,
      readOnly: true,
    },
  ],
};
const checked = (appRoot: string, state: string): Checked => {
  const row = {
    publicationId: "c".repeat(64),
    authorityRevision: revision,
    appRoot,
    sourceRevision: state === "changed" ? "d".repeat(64) : SOURCE,
    versionId: "main",
    approved: state !== "stopped",
    active: state !== "stopped",
    datasetCapability: stock,
    accessApproval: { by: "person" as const },
  };
  const approval = state === "new" || state === "stopped" ? null : row;
  return {
    kind: "localChecked",
    appRoot,
    review: !approval
      ? "unapproved"
      : state === "gone"
        ? "unchecked"
        : state === "changed" || state === "renamed and changed"
          ? "changed"
          : "approved",
    approval,
    ended: state === "stopped" ? [row] : [],
    source: { sourceRevision: SOURCE, sourcePaths: [`${appRoot}/main.ts`] },
    ...(state === "gone" ? { source: undefined, sourceError: "The app's folder is gone." } : {}),
    ...(state === "rules" ? { collectionsChanged: true } : {}),
    ...(state === "rules" || state === "unchecked" ? { collectionsUnchecked: true } : {}),
  };
};

/** Each app's state in main, which an approval or an agent changes. */
let apps: Record<string, string>;
let sentNotices: NoticeRow[] | undefined;
/** The approvals' revision, which something else can move on. */
let revision = 1;
const listeners = new Set<(event: { workspaceId: string }) => void>();
const answer = async (request: OwnerAppPublicationRequest): Promise<unknown> => {
  switch (request.action) {
    case "personalFolder":
      return {
        kind: "personalFolder",
        path: "/apps",
        apps: Object.entries(apps).map(([appRoot, state]) => ({
          appRoot,
          ...(state === "gone" || state.startsWith("renamed") ? { missing: true } : {}),
        })),
      };
    case "checkLocal":
      if (apps[request.appRoot] === "unreadable") throw new Error("The folder is locked.");
      return checked(request.appRoot, apps[request.appRoot]!);
    case "prepareLocal":
      return {
        kind: "prepared",
        approvalId: "af28e679-fb6e-4b69-b852-c6f643e5d7ac",
        candidateDigest: DIGEST,
        appRoot: request.appRoot,
        versionId: "main",
        sourceRevision: SOURCE,
        sourcePaths: [`${request.appRoot}/main.ts`],
        likelySecrets: [],
        capabilities: [stock],
        externalNetwork: true,
        local: true,
        ...(apps[request.appRoot] === "rules"
          ? { change: { adds: ["use the changed rules of Stock"], drops: [] } }
          : {}),
      };
    case "approve":
      for (const appRoot of Object.keys(apps)) apps[appRoot] = "ready";
      return {
        kind: "published",
        publicationId: "c".repeat(64),
        authorityRevision: 1,
        local: true,
      };
    case "launchLocal":
      return { kind: "localLaunched", publicationId: request.publicationId, url: OPENS };
    case "withdraw":
      if (request.expectedAuthorityRevision !== revision)
        throw new Error("The app's approval changed. Try again.");
      // Without an approval or a folder, main no longer lists it.
      delete apps.trip;
      return { kind: "withdrawn", publicationId: request.publicationId, authorityRevision: 2 };
    default:
      return { kind: "cancelled" };
  }
};
const api = {
  publishOwnerApp: vi.fn(answer),
  openExternalUrl: vi.fn(async (_request: { url: string }) => undefined),
  cloudStatus: vi.fn(async () => ({ connected: true, settled: true, workspaceSynced: false })),
  getUserSettings: vi.fn(),
  listRelayShareLinks: vi.fn(),
  onLocalAppsChanged: vi.fn((listener: (event: { workspaceId: string }) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }),
  onWorkspaceActivity: vi.fn(() => () => {}),
  markNotices: vi.fn(async () => undefined),
};
const reportError = vi.fn();
const report = vi.fn();
const actions = (action: string) =>
  api.publishOwnerApp.mock.calls.filter(([request]) => request.action === action);

function Shown({ owner }: { owner: string | null }) {
  return (
    <YourApps
      workspaceId="ws"
      owner={owner}
      disabled={false}
      sentNotices={sentNotices}
      onChanged={() => {}}
      showSuccess={() => () => {}}
      reportError={reportError}
      report={report}
      clear={vi.fn()}
    />
  );
}
const show = (owner: string | null = "Grace") =>
  render(
    <WorkspaceSessionProvider workspaceId="ws">
      <Shown owner={owner} />
    </WorkspaceSessionProvider>,
  );
const user = userEvent.setup();
const openList = async () => {
  await user.click(screen.getByRole("button", { name: "Your apps" }));
  return screen.getByRole("dialog", { name: "Your apps" });
};
const row = (appRoot: string) => within(screen.getByTestId(`your-app-${appRoot}`));
const buttons = (appRoot: string) =>
  row(appRoot)
    .getAllByRole("button")
    .map((button) => button.textContent);

beforeEach(() => {
  apps = {};
  sentNotices = undefined;
  revision = 1;
  listeners.clear();
  vi.stubGlobal("dohcDesktop", api);
});
afterEach(async () => {
  cleanup();
  await new Promise((resolve) => setTimeout(resolve));
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  api.publishOwnerApp.mockImplementation(answer);
});

it("shows which apps open, which wait and why, with each one's next step", async () => {
  apps = {
    board: "ready",
    costs: "new",
    map: "changed",
    rules: "rules",
    old: "stopped",
    far: "unchecked",
    lost: "gone",
  };
  show();
  expect(api.publishOwnerApp).not.toHaveBeenCalled();
  await openList();
  await row("board").findByText("Ready to open");
  expect(buttons("board")).toEqual(["Offer to owner", "App access", "Open"]);
  await row("costs").findByText("Waits for you");
  expect(buttons("costs")).toEqual(["Offer to owner", "App access"]);
  // The approved version still opens while a change waits.
  for (const waiting of ["map", "rules"]) {
    await row(waiting).findByText("Changes wait for you");
    expect(buttons(waiting)).toEqual(["Offer to owner", "App access", "Open"]);
  }
  await row("old").findByText("Stopped");
  expect(buttons("old")).toEqual(["Offer to owner", "App access"]);
  // What dohc couldn't check never reads as ready. An app without its folder has no files to offer.
  await row("far").findByText("Couldn’t check");
  expect(buttons("far")).toEqual(["Offer to owner", "App access", "Open"]);
  await row("lost").findByText("Folder missing");
  expect(buttons("lost")).toEqual(["App access", "Open"]);
  const next = [...document.querySelectorAll("[data-next]")].map((button) => button.textContent);
  expect(next).toEqual(["Open", ...Array<string>(6).fill("App access")]);
  cleanup();
  // Below Edit there is nothing to offer, and the person's own apps stay theirs.
  show(null);
  await openList();
  await row("board").findByText("Ready to open");
  expect(buttons("board")).toEqual(["App access", "Open"]);
});

// The folder is "Trip" now, on a disk that ignores case, so main still reads it as "trip".
it.each(["renamed", "renamed and changed", "gone"])(
  "stops an app whose folder is %s, and prepares nothing for it",
  async (state) => {
    apps = { trip: state, board: "ready" };
    show();
    await openList();
    await row("trip").findByText("Folder missing");
    const next = row("trip").getByRole("button", { name: "App access" });
    expect(next.hasAttribute("data-next")).toBe(true);
    await user.click(row("trip").getByRole("button", { name: "App access" }));
    const remove = await screen.findByRole("button", { name: "Remove approval" });
    // Only the approval counts now: nothing waits, loads or failed.
    const card = within(screen.getByTestId("app-publication-dialog"));
    expect(card.queryByTestId("app-publication-approve")).toBeNull();
    expect(card.queryByText(/Loading/)).toBeNull();
    expect(card.queryByRole("alert")).toBeNull();
    // A removal that main refuses keeps the card open, with the reason.
    revision = 2;
    await user.click(remove);
    await card.findByText("The app's approval changed. Try again.");
    await user.click(await screen.findByRole("button", { name: "Remove approval" }));
    await waitFor(() => expect(screen.queryByTestId("your-app-trip")).toBeNull());
    expect(screen.queryByTestId("app-publication-dialog")).toBeNull();
    await row("board").findByText("Ready to open");
    expect(actions("prepareLocal")).toEqual([]);
    expect(reportError).not.toHaveBeenCalled();
  },
);

it("opens an app in the browser, and reports one that doesn't open", async () => {
  apps = { board: "ready" };
  show();
  await openList();
  await user.click(await row("board").findByRole("button", { name: "Open" }));
  await waitFor(() => expect(api.openExternalUrl).toHaveBeenCalledWith({ url: OPENS }));
  const failure = new Error("Your access to this share ended.");
  api.publishOwnerApp.mockImplementation(async (request) => {
    if (request.action === "launchLocal") throw failure;
    return answer(request);
  });
  await user.click(await row("board").findByRole("button", { name: "Open" }));
  await waitFor(() =>
    expect(reportError).toHaveBeenCalledWith(
      "dohc could not open board.",
      failure,
      expect.any(Function),
      undefined,
      "your-app-open:board",
    ),
  );
  expect(api.openExternalUrl).toHaveBeenCalledOnce();
  // Try again in Notices opens it, also once the list is closed.
  await user.keyboard("{Escape}");
  api.publishOwnerApp.mockImplementation(answer);
  act(() => reportError.mock.lastCall![2]());
  await waitFor(() => expect(api.openExternalUrl).toHaveBeenCalledTimes(2));
});

it.each(["new", "stopped"])(
  "allows a %s app in App access, opens it and returns to its row",
  async (state) => {
    apps = { costs: state };
    show();
    const list = await openList();
    await user.click(await row("costs").findByRole("button", { name: "App access" }));
    const card = await screen.findByTestId("app-publication-dialog");
    expect(await within(card).findByText('Runs "readStock"')).toBeTruthy();
    // Nothing of an owner's app shows: no publishing, links, phones, work summary, Main or preview.
    expect(card.textContent).not.toMatch(/publish|link|phone|summary|main\b|private home|preview/i);
    for (const read of [api.listRelayShareLinks, api.getUserSettings])
      expect(read).not.toHaveBeenCalled();
    expect(actions("list")).toEqual([]);
    const approve = within(card).getByRole("button", { name: "Approve and open" });
    await waitFor(() => expect((approve as HTMLButtonElement).disabled).toBe(false));
    // Main says the approval changed while the card still opens the app, or only once it has closed.
    const opens = Promise.withResolvers<void>();
    api.openExternalUrl.mockReturnValueOnce(opens.promise as Promise<undefined>);
    const changed = () =>
      act(() => listeners.forEach((listener) => listener({ workspaceId: "ws" })));
    await user.click(approve);
    if (state === "new") {
      await waitFor(() => expect(api.openExternalUrl).toHaveBeenCalled());
      changed();
      await row("costs").findByText("Ready to open");
    }
    opens.resolve();
    await waitFor(() => expect(screen.queryByTestId("app-publication-dialog")).toBeNull());
    expect(api.openExternalUrl).toHaveBeenCalledExactlyOnceWith({ url: OPENS });
    changed();
    await row("costs").findByText("Ready to open");
    expect(list.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(row("costs").getByRole("button", { name: "App access" }));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Your apps" }));
  },
);

it("says a list's rules changed, in the card's own words", async () => {
  apps = { rules: "rules" };
  show();
  await openList();
  await user.click(await row("rules").findByRole("button", { name: "App access" }));
  const card = await screen.findByTestId("app-publication-dialog");
  expect(await within(card).findByText("Can also use the changed rules of Stock")).toBeTruthy();
  expect(card.textContent).toContain(
    "A Collection this app uses changed since it was approved.dohc couldn’t check whether the approved version still runs.",
  );
  const approve = within(card).getByRole("button", { name: "Approve changes" });
  await waitFor(() => expect((approve as HTMLButtonElement).disabled).toBe(false));
  await user.click(approve);
  await waitFor(() => expect(screen.queryByTestId("app-publication-dialog")).toBeNull());
  expect(api.openExternalUrl).not.toHaveBeenCalled();
});

it("follows what an agent or the card changes while the list is open, in this workspace only", async () => {
  apps = { board: "ready" };
  show();
  await openList();
  await row("board").findByText("Ready to open");
  apps.board = "stopped";
  act(() => listeners.forEach((listener) => listener({ workspaceId: "other" })));
  expect(actions("checkLocal")).toHaveLength(1);
  act(() => listeners.forEach((listener) => listener({ workspaceId: "ws" })));
  await row("board").findByText("Stopped");
});

it("says there are none yet, and lets a failed list or check be read again", async () => {
  show();
  const list = await openList();
  await within(list).findByText(/Ask your agent to build one/);
  await user.click(within(list).getByRole("button", { name: "Close" }));

  api.publishOwnerApp.mockRejectedValueOnce(new Error("The folder is locked."));
  await openList();
  const again = await screen.findByTestId("your-apps-retry");
  expect(reportError).toHaveBeenCalledWith(
    "dohc could not list your apps.",
    expect.any(Error),
    expect.any(Function),
    undefined,
    "your-apps",
  );
  apps = { board: "unreadable" };
  await user.click(within(again).getByRole("button", { name: "Try again" }));
  const retry = await row("board").findByTestId("your-app-retry");
  expect(reportError).toHaveBeenLastCalledWith(
    "dohc could not check board.",
    expect.any(Error),
    expect.any(Function),
    undefined,
    "your-app:board",
  );
  apps.board = "ready";
  await user.click(within(retry).getByRole("button", { name: "Try again" }));
  await row("board").findByText("Ready to open");
});

it("opens the list and reads again from Notices once it is closed, with a notice for each app", async () => {
  api.publishOwnerApp.mockRejectedValueOnce(new Error("The folder is locked."));
  show();
  await openList();
  await screen.findByTestId("your-apps-retry");
  await user.keyboard("{Escape}");
  apps = { board: "unreadable", costs: "unreadable" };
  act(() => reportError.mock.lastCall![2]());
  await screen.findByTestId("your-app-board");
  await row("board").findByTestId("your-app-retry");
  await row("costs").findByTestId("your-app-retry");
  const rows = reportError.mock.calls.slice(1);
  expect(rows.map((call) => call[4]).sort()).toEqual(["your-app:board", "your-app:costs"]);
  await user.keyboard("{Escape}");
  apps = { board: "ready", costs: "ready" };
  act(() => rows[0]![2]());
  await screen.findByTestId("your-app-board");
  await row("board").findByText("Ready to open");
  await row("costs").findByText("Ready to open");
});

it("approves an app in a folder named as the built-in island, and asks no server about it", async () => {
  apps = { "workshop-island": "new" };
  show();
  await openList();
  await user.click(await row("workshop-island").findByRole("button", { name: "App access" }));
  const approve = await screen.findByRole("button", { name: "Approve and open" });
  await waitFor(() => expect((approve as HTMLButtonElement).disabled).toBe(false));
  expect(actions("stage")).toEqual([]);
  expect(api.cloudStatus).not.toHaveBeenCalled();
});

it("returns focus to Your apps when a notice that is gone by then opened the list", async () => {
  const wait = {
    noticeId: "app-waits:1",
    kind: "app-waits",
    workspaceId: "ws",
    title: "board waits for you",
    body: "It asks to use Stock.",
    target: { path: "board" },
    readAtMs: null,
  } as NoticeRow;
  apps = { board: "new" };
  sentNotices = [wait];
  show();
  const toast = document.body.appendChild(document.createElement("button"));
  toast.focus();
  await waitFor(() => expect(report).toHaveBeenCalledOnce());
  act(() => report.mock.lastCall![0].action.run());
  await screen.findByTestId("your-app-board");
  await row("board").findByText("Waits for you");
  // Its own row checked it.
  expect(actions("checkLocal")).toHaveLength(1);
  toast.remove();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Your apps" }));
});

it("drops an answer that comes after the workspace closed", async () => {
  apps = { board: "ready" };
  const launched = Promise.withResolvers<unknown>();
  api.publishOwnerApp.mockImplementation((request) =>
    request.action === "launchLocal" ? launched.promise : answer(request),
  );
  const view = show();
  await openList();
  await user.click(await row("board").findByRole("button", { name: "Open" }));
  await waitFor(() => expect(actions("launchLocal")).toHaveLength(1));
  view.unmount();
  launched.resolve({ kind: "localLaunched", publicationId: "c".repeat(64), url: OPENS });
  await new Promise((resolve) => setTimeout(resolve));
  expect(api.openExternalUrl).not.toHaveBeenCalled();
  expect(reportError).not.toHaveBeenCalled();
});
