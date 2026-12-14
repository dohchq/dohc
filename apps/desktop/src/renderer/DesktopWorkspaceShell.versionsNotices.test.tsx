// @vitest-environment jsdom
import "./DesktopWorkspaceShell.testSupport";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { Workspace } from "./DesktopWorkspaceShell";
import { CollectionFieldWriteHost } from "./collections/recordFieldWrites";
import { historyPageFields } from "../testing/historyPageFixture";
import { deferred } from "../testing/deferred";
import { VERSIONS_TAB_PATH } from "./workbench/workbenchState";
import {
  DesktopWorkspaceShell,
  OTHER_WORKSPACE,
  WORKSPACE,
  makeBridge,
  shellBootstrapProps,
  storedStateWithTabs,
} from "./DesktopWorkspaceShell.testHarness";

type Read = "lastChanges" | "counts" | "conflicts";
type Step = "ok" | "fail" | "hold";

const MAIN = {
  id: "main",
  name: "Main",
  kind: "main" as const,
  createdAtMs: 0,
  canMergeIntoMain: false,
};
const DRAFT = {
  id: "draft",
  name: "Draft",
  kind: "named" as const,
  createdAtMs: 1,
  canMergeIntoMain: true,
  madeFromVersionId: "main",
};
const BROKE: Record<Read, string> = {
  lastChanges: "last changes broke",
  counts: "count broke",
  conflicts: "conflicts broke",
};

function versionsShell(activeVersionId = MAIN.id) {
  const bridge = makeBridge(
    Promise.resolve(storedStateWithTabs([VERSIONS_TAB_PATH], VERSIONS_TAB_PATH)),
  );
  const plan: Record<Read, Step[]> = { lastChanges: [], counts: [], conflicts: [] };
  const held: Record<Read, Array<ReturnType<typeof deferred<never>>>> = {
    lastChanges: [],
    counts: [],
    conflicts: [],
  };
  const calls: Record<Read, number> = { lastChanges: 0, counts: 0, conflicts: 0 };
  const answered: Array<Promise<unknown>> = [];
  let moment = 0;
  const answer = <T,>(read: Read, ok: T): Promise<T> => {
    calls[read] += 1;
    const step = plan[read].shift() ?? "ok";
    if (step !== "hold") {
      const given = step === "ok" ? Promise.resolve(ok) : Promise.reject(new Error(BROKE[read]));
      answered.push(given);
      return given;
    }
    const wait = deferred<never>();
    held[read].push(wait);
    return wait.promise;
  };
  Object.assign(bridge, {
    listWorkspaceVersions: vi.fn(async () => ({
      versions: [MAIN, DRAFT],
      activeVersionId,
      ...historyPageFields,
    })),
    listVersionLastChanges: vi.fn(() =>
      answer("lastChanges", {
        versions: [
          { versionId: "main", lastChange: null },
          { versionId: "draft", lastChange: null },
        ],
      }),
    ),
    countWorkspaceVersionChanges: vi.fn(() => answer("counts", { count: 2 })),
    countWorkspaceVersionConflicts: vi.fn(() => answer("conflicts", { versions: [], more: false })),
    // Each refresh finds a newer moment, so the page reads its history again.
    listEngineMoments: vi.fn(async () => ({
      moments: [],
      nextCursor: null,
      latestMomentOrder: (moment += 1),
      activeVersionId,
      ...historyPageFields,
    })),
  });
  vi.stubGlobal("dohcDesktop", bridge);
  const view = (workspace: Workspace) => (
    <>
      <CollectionFieldWriteHost />
      <DesktopWorkspaceShell
        workspace={workspace}
        workspaces={[WORKSPACE, OTHER_WORKSPACE]}
        {...shellBootstrapProps(bridge)}
        onSwitchWorkspace={() => {}}
      />
    </>
  );
  const rendered = render(view(WORKSPACE));
  return {
    bridge,
    plan,
    held,
    calls,
    answered,
    switchTo: (workspace: Workspace) => rendered.rerender(view(workspace)),
  };
}

const READ_WORDS =
  /dohc could not (read when each version|count the files|read which merges|finish loading Versions)/;

function toasts() {
  return screen
    .queryAllByTestId("workspace-shell-error")
    .filter((toast) => READ_WORDS.test(toast.textContent ?? ""))
    .map((toast) => ({
      text: toast.textContent,
      buttons: within(toast)
        .queryAllByRole("button")
        .map((button) => button.getAttribute("aria-label") ?? button.textContent),
    }));
}

async function rows(user: ReturnType<typeof userEvent.setup>) {
  if (screen.queryByTestId("notice-center") === null)
    await user.click(screen.getByTestId("notice-center-toggle"));
  const panel = await screen.findByTestId("notice-center");
  const found = [...panel.querySelectorAll<HTMLElement>("[data-testid^='notice-shell-error-']")]
    .filter(
      (row) =>
        /^notice-shell-error-\d+$/.test(row.dataset.testid ?? "") &&
        READ_WORDS.test(row.textContent ?? ""),
    )
    .map((row) => ({
      text: row.textContent,
      buttons: within(row)
        .queryAllByRole("button")
        .map((button) => button.getAttribute("aria-label") ?? button.textContent),
      unread: within(row).queryByTestId(`${row.dataset.testid}-unread`) !== null,
    }));
  await user.click(screen.getByTestId("notice-center-toggle"));
  await waitFor(() => expect(screen.queryByTestId("notice-center")).toBeNull());
  return found;
}

async function opened() {
  await waitFor(() => expect(screen.getByTestId("workspace-shell").dataset.ready).toBe("true"));
  await screen.findByTestId("versions-page");
}

async function settled(
  shell: ReturnType<typeof versionsShell>,
  counts: Partial<Record<Read, number>>,
) {
  await waitFor(() => {
    for (const [read, count] of Object.entries(counts))
      expect(shell.calls[read as Read]).toBe(count);
  });
  await act(async () => {
    await Promise.allSettled(shell.answered);
  });
}

async function look(user: ReturnType<typeof userEvent.setup>) {
  return { toasts: toasts(), rows: await rows(user) };
}

function toast(): HTMLElement {
  const [found] = screen
    .getAllByTestId("workspace-shell-error")
    .filter((shown) => READ_WORDS.test(shown.textContent ?? ""));
  return found!;
}

it("clears Not versioned only from the file a draft has finished recording", async () => {
  const { bridge } = versionsShell(DRAFT.id);
  bridge.listNotVersionedFiles.mockResolvedValue({ paths: ["a.md", "b.md"] });
  await opened();
  const marked = () =>
    screen
      .getAllByTestId("tree-row")
      .filter((row) => row.dataset.notVersioned === "true")
      .map((row) => row.dataset.path);
  await waitFor(() => expect(marked()).toEqual(["a.md", "b.md"]));

  // The same two files stay in the Explorer. Only a.md now belongs to the draft.
  bridge.listNotVersionedFiles.mockResolvedValue({ paths: ["b.md"] });
  act(() =>
    bridge.emitWorkspaceActivity({
      workspaceId: WORKSPACE.workspaceId,
      paths: ["a.md"],
      pathSetChanged: false,
    }),
  );
  await waitFor(() => expect(marked()).toEqual(["b.md"]));

  bridge.listNotVersionedFiles.mockResolvedValue({ paths: [] });
  act(() => bridge.emitWorkspaceActivity({ workspaceId: WORKSPACE.workspaceId }));
  await waitFor(() => expect(marked()).toEqual([]));
});

describe("the Versions page's read notices, as a person sees them", () => {
  it("fail", async () => {
    const shell = versionsShell();
    shell.plan.lastChanges.push("fail");
    const user = userEvent.setup();
    await opened();
    await settled(shell, { lastChanges: 1, conflicts: 1, counts: 1 });
    expect(await look(user)).toMatchInlineSnapshot(`
      {
        "rows": [
          {
            "buttons": [
              "Dismiss notice",
              "Try again",
              "Details",
            ],
            "text": "Unreaddohc could not read when each version last changed. last changes brokenowTry againDetails",
            "unread": true,
          },
        ],
        "toasts": [
          {
            "buttons": [
              "Try again",
              "Details",
              "Dismiss workspace error",
            ],
            "text": "dohc could not read when each version last changed. last changes brokeTry againDetails",
          },
        ],
      }
    `);
  });

  it("fail, Try again succeeds", async () => {
    const shell = versionsShell();
    shell.plan.lastChanges.push("fail");
    const user = userEvent.setup();
    await opened();
    await settled(shell, { lastChanges: 1, conflicts: 1, counts: 1 });
    await user.click(within(toast()).getByRole("button", { name: "Try again" }));
    await settled(shell, { lastChanges: 2, conflicts: 1 });
    expect(await look(user)).toMatchInlineSnapshot(`
      {
        "rows": [],
        "toasts": [],
      }
    `);
  });

  it("a failure during a workspace switch", async () => {
    const shell = versionsShell();
    shell.plan.lastChanges.push("fail");
    shell.plan.conflicts.push("hold");
    const user = userEvent.setup();
    await opened();
    await settled(shell, { lastChanges: 1, conflicts: 1, counts: 1 });
    shell.plan.lastChanges.push("hold");
    shell.plan.conflicts.push("hold");
    shell.switchTo(OTHER_WORKSPACE);
    await opened();
    await act(async () => {
      shell.held.conflicts[0]!.reject(new Error(BROKE.conflicts));
      await shell.held.conflicts[0]!.promise.catch(() => undefined);
    });
    expect(await look(user)).toMatchInlineSnapshot(`
      {
        "rows": [],
        "toasts": [],
      }
    `);
  });
});
