// @vitest-environment jsdom

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ListCollectionAutomationsResult } from "../../ipc/bridgeContract";
import { automationCount, AutomationsPanel, useCollectionAutomations } from "./AutomationsPanel";
import type { SharedAutomationDefinitions } from "./SharedAutomationsPanel";
import type { Automation } from "./automationSentence";

const HASH = "a".repeat(64);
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

function shared(entries: Entry[]): ListCollectionAutomationsResult {
  return {
    status: "shared",
    definitions: {
      file: { status: "read", entries },
      contentHash: HASH,
      canSwitch: true,
      sync: "accepted",
    },
  };
}

function makeBridge(listed: ListCollectionAutomationsResult) {
  const bridge = {
    listCollectionAutomations: vi.fn(async () => listed),
    listAutomationHolds: vi.fn(async () => ({ holds: [], unreadable: false })),
    onCollectionAutomationsChanged: vi.fn(() => () => undefined),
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
  return { bridge };
}

const ignore = () => undefined;

function Panel() {
  const automations = useCollectionAutomations("ws-view", "Tasks", ignore);
  return (
    <>
      <span data-testid="count">{automationCount(automations.file)}</span>
      <AutomationsPanel
        workspaceId="ws-view"
        collectionPath="Tasks"
        automations={automations}
        fields={[]}
        focus={null}
        closeAsk={0}
        onClose={ignore}
        onOpenFile={ignore}
        onOpenScheduleSettings={ignore}
        onError={ignore}
        onNotice={ignore}
      />
    </>
  );
}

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
});
