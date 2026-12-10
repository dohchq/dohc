// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ListCollectionAutomationsResult,
  SwitchCollectionAutomationPayload,
  SwitchCollectionAutomationResult,
} from "../../ipc/bridgeContract";
import { deferred } from "../../testing/deferred";
import {
  automationCount,
  AutomationsPanel,
  useCollectionAutomations,
  type AutomationFocus,
} from "./AutomationsPanel";
import type { SharedAutomationDefinitions } from "./SharedAutomationsPanel";
import type { Automation } from "./automationSentence";

const HASH = "a".repeat(64);
const NEXT = "b".repeat(64);
const PERSONAL = "This automation has a personal step and cannot be switched through a share.";
const stamp: Automation = {
  id: "stamp",
  name: "Stamp the finish date",
  enabled: true,
  when: {
    kind: "field-changed",
    field: "Status",
    to: { kind: "literal", value: "Done" },
    table: null,
  },
  if: null,
  do: [
    {
      kind: "set",
      values: [{ field: "Finished on", value: { kind: "formula", expression: "today()" } }],
      records: null,
      operation: null,
    },
  ],
};
const nudge: Automation = {
  ...stamp,
  id: "nudge",
  name: "Nudge the owner",
  enabled: false,
  when: { kind: "record-added", table: null },
};

type Entry = Extract<SharedAutomationDefinitions["file"], { status: "read" }>["entries"][number];
const valid = (automation: Automation, overrides: Partial<Entry> = {}): Entry =>
  ({
    status: "valid",
    automation,
    enabledInFile: automation.enabled,
    canSwitch: true,
    ...overrides,
  }) as Entry;

function shared(
  entries: Entry[],
  overrides: Partial<SharedAutomationDefinitions> = {},
): ListCollectionAutomationsResult {
  return {
    status: "shared",
    definitions: {
      file: { status: "read", entries },
      contentHash: HASH,
      canSwitch: true,
      sync: "accepted",
      ...overrides,
    },
  };
}

function makeBridge(first: ListCollectionAutomationsResult) {
  let current = first;
  const listeners = new Set<(event: { workspaceId: string }) => void>();
  const bridge = {
    listCollectionAutomations: vi.fn(async (): Promise<ListCollectionAutomationsResult> => current),
    listAutomationHolds: vi.fn(async () => ({ holds: [], unreadable: false })),
    switchCollectionAutomation: vi.fn(
      async (
        _payload: SwitchCollectionAutomationPayload,
      ): Promise<SwitchCollectionAutomationResult> => ({
        status: "written",
        contentHash: NEXT,
        sync: "pending",
      }),
    ),
    onCollectionAutomationsChanged: vi.fn((listener: (event: { workspaceId: string }) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    // The owner's panel stands in while the list loads; a shared one reads no runs.
    listCollectionAutomationRuns: vi.fn(async () => ({
      status: "listed" as const,
      runs: [],
      next: null,
    })),
    onWorkspaceActivity: vi.fn(() => () => undefined),
    onAutomationRunsChanged: vi.fn(() => () => undefined),
    onAutomationHoldsChanged: vi.fn(() => () => undefined),
    readScheduleHost: vi.fn(async () => ({ kind: "this-computer" as const })),
    onScheduleHostChanged: vi.fn(() => () => undefined),
    onCloudSessionChanged: vi.fn(() => () => undefined),
  };
  vi.stubGlobal("dohcDesktop", bridge);
  return {
    bridge,
    replace: (next: ListCollectionAutomationsResult) => {
      current = next;
    },
    changed: (workspaceId: string) =>
      act(() => {
        for (const listener of listeners) listener({ workspaceId });
      }),
  };
}

type ErrorReport = (fallback: string, error: unknown, retry?: (() => void) | null) => void;
const ignoreError: ErrorReport = () => undefined;

function Panel(props: {
  workspaceId?: string;
  focus?: AutomationFocus | null;
  onError?: ErrorReport;
  onOpenFile?: (path: string) => void;
  closeAsk?: number;
  onClose?: () => void;
}) {
  const onError = props.onError ?? ignoreError;
  const workspaceId = props.workspaceId ?? "ws-view";
  const automations = useCollectionAutomations(workspaceId, "Tasks", onError);
  return (
    <>
      <span data-testid="count">{automationCount(automations.file)}</span>
      <AutomationsPanel
        workspaceId={workspaceId}
        collectionPath="Tasks"
        automations={automations}
        fields={[]}
        focus={props.focus ?? null}
        closeAsk={props.closeAsk ?? 0}
        onClose={props.onClose ?? (() => undefined)}
        onOpenFile={props.onOpenFile ?? (() => undefined)}
        onOpenScheduleSettings={() => undefined}
        onError={onError}
        onNotice={() => undefined}
      />
    </>
  );
}

const switchOf = (id: string) =>
  within(screen.getByTestId(`automation-${id}`)).getByRole("switch") as HTMLButtonElement;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the ⚡ panel of a Collection reached through a share", () => {
  it("lists each automation as the file says, with a switch only where the share allows one, and no runs", async () => {
    const { bridge } = makeBridge(
      shared([valid(stamp), valid(nudge, { canSwitch: false, switchReason: PERSONAL })]),
    );
    render(<Panel />);
    const on = await screen.findByTestId("automation-stamp");
    expect(on.textContent).toContain("When Status becomes Done, set Finished on to today");
    expect(
      within(on)
        .getByRole("switch", { name: "Stamp the finish date" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    const off = screen.getByTestId("automation-nudge");
    expect(within(off).queryByRole("switch")).toBeNull();
    expect(within(off).getByText("Off")).toBeTruthy();
    expect(within(off).getByText(PERSONAL)).toBeTruthy();
    expect(screen.getByTestId("count").textContent).toBe("2");
    expect(screen.getByText("Run history stays on the owner's computer.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /actions$/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "New automation" })).toBeNull();
    expect(screen.queryByText(/No automations/)).toBeNull();
    expect(bridge.listCollectionAutomationRuns).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toMatch(/running|stopped/i);
  });

  it("reports a file that changed after it was read as a toast and a Notices row, reads it again, and Try again switches over it", async () => {
    const user = userEvent.setup();
    const onError = vi.fn();
    const { bridge, replace } = makeBridge(shared([valid(stamp)]));
    bridge.switchCollectionAutomation.mockResolvedValueOnce({ status: "conflict" });
    render(<Panel onError={onError} />);
    replace(shared([valid({ ...stamp, name: "Stamp the date" })], { contentHash: NEXT }));
    await user.click(await screen.findByRole("switch", { name: "Stamp the finish date" }));
    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        'automations.yaml changed after dohc read it, so dohc did not switch "Stamp the finish date" off.',
        null,
        expect.any(Function),
      ),
    );
    expect(switchOf("stamp").getAttribute("aria-label")).toBe("Stamp the date");
    expect(switchOf("stamp").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("automation-stamp").textContent).not.toMatch(
      /changed after|Waiting to sync/,
    );
    act(() => (onError.mock.calls[0]?.[2] as () => void)());
    await waitFor(() => expect(bridge.switchCollectionAutomation).toHaveBeenCalledTimes(2));
    expect(bridge.switchCollectionAutomation).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: false, expectedContentHash: NEXT }),
    );
  });

  it("drops a switch's answer once the panel shows another workspace", async () => {
    const user = userEvent.setup();
    const onError = vi.fn();
    const { bridge } = makeBridge(shared([valid(stamp)]));
    const sent = deferred<SwitchCollectionAutomationResult>();
    bridge.switchCollectionAutomation.mockReturnValueOnce(sent.promise);
    const { rerender } = render(<Panel onError={onError} />);
    await user.click(await screen.findByRole("switch", { name: "Stamp the finish date" }));
    rerender(<Panel workspaceId="ws-2" onError={onError} />);
    await waitFor(() =>
      expect(bridge.listCollectionAutomations).toHaveBeenCalledWith({
        workspaceId: "ws-2",
        collectionPath: "Tasks",
      }),
    );
    await act(async () => sent.resolve({ status: "refused-write", reason: "The share ended." }));
    expect(onError).not.toHaveBeenCalled();
    expect(screen.queryByText("Waiting to sync")).toBeNull();
    expect(switchOf("stamp").disabled).toBe(false);
  });
});
