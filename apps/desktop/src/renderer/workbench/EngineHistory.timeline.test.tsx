// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Fragment, type ReactNode } from "react";
import type { EngineMomentRecord, TimelineEntry } from "../../ipc/bridgeContract";
import { formatChatTime } from "../time";
import { EngineHistoryView, HistoryRow, type HistoryCollections } from "./EngineHistory";

// This suite checks what each row says and offers, not viewport measurement.
// The real virtualizer is covered by history-virtualization.spec.ts.
vi.mock("@legendapp/list/react", () => ({
  LegendList: ({
    data,
    renderItem,
    ListFooterComponent,
  }: {
    data: unknown[];
    renderItem: (props: { item: unknown; index: number }) => ReactNode;
    ListFooterComponent: ReactNode;
  }) => (
    <>
      {data.map((item, index) => (
        <Fragment key={index}>{renderItem({ item, index })}</Fragment>
      ))}
      {ListFooterComponent}
    </>
  ),
}));

afterEach(cleanup);

const BUDGET = "00000000-0000-4000-8000-000000000001";
const GUESTS = "00000000-0000-4000-8000-000000000002";
const DAY = new Date(2026, 9, 16, 12).getTime();

function file(id: string, overrides: Partial<EngineMomentRecord> = {}): TimelineEntry {
  return {
    kind: "file",
    moment: {
      id,
      versionId: "main",
      path: "notes/plan.md",
      recordedAtMs: DAY,
      operation: "write",
      origin: "local-file",
      momentOrder: 1,
      ...overrides,
    },
  };
}
const version: TimelineEntry = {
  kind: "version",
  version: {
    id: "draft",
    workspaceId: "workspace",
    kind: "named",
    name: "Draft",
    createdAtMs: DAY - 1_000,
  },
};
const workspaceStart: TimelineEntry = {
  kind: "version",
  version: {
    id: "main",
    workspaceId: "workspace",
    kind: "main",
    name: "Main",
    createdAtMs: DAY - 9_000,
  },
};
function change(
  revision: number,
  recordedAtMs: number | null,
  datasetId = BUDGET,
  name = "Budget",
  options: { sortAtMs?: number | null; rulesApprovedBy?: string | null } = {},
): TimelineEntry {
  // A rules change has the engine's fixed operation and a schema; only it
  // can carry the agent that approved it.
  const rules = options.rulesApprovedBy !== undefined;
  return {
    kind: "collection",
    datasetId,
    name,
    sortAtMs: options.sortAtMs !== undefined ? options.sortAtMs : (recordedAtMs ?? DAY - 5_000),
    change: {
      revision,
      operation: rules ? "Fields and rules" : "addRow",
      callerReference: null,
      recordedAtMs,
      approvedRevisionHash: "a".repeat(64),
      changesetBytes: 10,
      attachmentCount: 0,
      ...(rules
        ? {
            schema: { previousRevisionHash: "b".repeat(64), revisionHash: "a".repeat(64) },
            approvalAgent: {
              kind: "agent" as const,
              label: options.rulesApprovedBy ?? null,
              labelSource: "agent-declared" as const,
            },
          }
        : {
            automation: {
              automationId: "automations.yaml#stamp",
              depth: 1,
              name: "Stamp the date",
            },
          }),
    },
  };
}

function view(props: Partial<Parameters<typeof EngineHistoryView>[0]> = {}) {
  const calls = { open: vi.fn(), retry: vi.fn(), openHistory: vi.fn() };
  const collections: HistoryCollections = new Map([
    [
      BUDGET,
      {
        name: "Budget",
        operationLabels: new Map([["addRow", "Add row"]]),
        openHistory: calls.openHistory,
      },
    ],
    [GUESTS, { name: "Guests" }],
  ]);
  render(
    <EngineHistoryView
      entries={[]}
      hasMore={false}
      loadingMore={false}
      onLoadMore={() => {}}
      onOpenMoment={calls.open}
      collections={collections}
      onRetry={calls.retry}
      {...props}
    />,
  );
  return calls;
}

const shrinkOf = (el: Element) => Number(el.className.match(/shrink-\[(\d+)\]/)?.[1] ?? 1);
// How much sooner each part of a History line gives way than the next.
const STEP = 1e6;

describe("History timeline rows", () => {
  it("shows files, versions and Collection changes as one list, each with its own way in", () => {
    const calls = view({ entries: [file("m-1"), version, change(4, DAY - 2_000)] });
    const rows = screen.getAllByRole("listitem").filter((row) => row.dataset.historyKey);
    expect(rows.map((row) => row.dataset.testid)).toEqual([
      "engine-moment",
      "history-version",
      "history-collection-change",
    ]);

    fireEvent.click(screen.getByTestId("engine-moment-open"));
    expect(calls.open).toHaveBeenCalledWith("m-1", "notes/plan.md");
    expect(rows[1]!.textContent).toContain("Created version Draft");
    expect(rows[1]!.querySelector("button")).toBeNull();
    const collection = screen.getByRole("button", { name: "Open Collection History for Budget" });
    expect(collection.textContent).toContain("Automation Stamp the date");
    fireEvent.click(collection);
    expect(calls.openHistory).toHaveBeenCalledOnce();
    // The Undo is in that History, so the timeline offers none.
    expect(screen.queryByRole("button", { name: /undo/i })).toBeNull();
  });

  it("draws a connected agent's change with the plug, apart from your agent of the same name", () => {
    const claude = (connected: boolean): Partial<EngineMomentRecord> => ({
      agentAuthorName: "Claude",
      authors: [
        connected
          ? { kind: "agent", agentId: "dohc-mcp", agentName: "Claude", onBehalfOf: "alice" }
          : { kind: "agent", agentId: "claude", onBehalfOf: "alice" },
      ],
      authorPresentations: [
        connected
          ? { group: "g-connected", hue: null, self: true, connected: true }
          : { group: "g-claude", hue: null, self: true },
      ],
    });
    const moved = (id: string, connected: boolean) =>
      file(id, { ...claude(connected), operation: "rename", path: `trip/${id}.md` });
    view({
      entries: [
        file("m-connected", claude(true)),
        file("m-yours", claude(false)),
        moved("moved-connected", true),
        moved("moved-yours", false),
      ],
    });
    const rows = screen.getAllByTestId("engine-moment");
    expect(
      rows.map((row) => row.querySelector("[data-agent-mark]")?.getAttribute("data-agent-mark")),
    ).toEqual(["connected", "agent", "connected", "agent"]);
    cleanup();
    const pass = (id: string) =>
      file(id, { ...claude(true), path: `notes/${id}.md`, correlationId: "request-1" });
    view({ entries: [pass("a"), pass("b")] });
    const source = screen.getByTestId("engine-moment-group-source");
    expect(source.querySelector("[data-agent-mark]")?.getAttribute("data-agent-mark")).toBe(
      "connected",
    );
    expect(source.textContent).toBe("Connected agent Claude");
  });

  it("opens a Collection's History from the keyboard", async () => {
    const user = userEvent.setup();
    const calls = view({ entries: [change(4, DAY - 2_000)] });
    await user.tab();
    await user.tab();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Open Collection History for Budget" }),
    );
    await user.keyboard("{Enter}");
    expect(calls.openHistory).toHaveBeenCalledOnce();
    await user.keyboard(" ");
    expect(calls.openHistory).toHaveBeenCalledTimes(2);
  });

  it("titles a Collection change with its operation's label, else by its Collection", () => {
    view({ entries: [change(4, DAY - 2_000), change(2, DAY - 3_000, GUESTS, "Guests")] });
    const [labelled, unlabelled] = screen
      .getAllByRole("listitem")
      .filter((row) => row.dataset.historyKey);
    expect(labelled!.querySelector('[data-testid="history-collection-title"]')!.textContent).toBe(
      "Add row",
    );
    expect(labelled!.textContent).not.toContain("addRow");
    expect(unlabelled!.querySelector('[data-testid="history-collection-title"]')!.textContent).toBe(
      "Changed Guests",
    );
    expect(
      unlabelled!.querySelector('[data-testid="history-collection-operation"]')!.textContent,
    ).toBe("addRow");
    // The title already names the Collection, so the line does not again.
    expect(unlabelled!.querySelector('[data-testid="history-collection-name"]')).toBeNull();
    const button = screen.getByRole("button", { name: "Open Collection History for Budget" });
    const description = document.getElementById(button.getAttribute("aria-describedby")!);
    expect(description?.hidden).toBe(true);
    expect(description?.textContent).toBe(
      `Add row, Automation Stamp the date, Budget, ${formatChatTime(DAY - 2_000).label}`,
    );
  });

  it("cuts a Collection change's line from its end inward, keeping the Collection's name", () => {
    view({
      entries: [
        change(4, DAY - 2_000, GUESTS, "Guests", { rulesApprovedBy: "trip-agent" }),
        change(2, null, GUESTS, "Guests"),
      ],
    });
    const [rules, undated] = screen
      .getAllByRole("listitem")
      .filter((row) => row.dataset.historyKey);
    const line = within(rules!).getByTestId("history-collection-line");
    const [title, agent, name] = [...line.children];
    expect([title, agent, name].map((el) => el!.getAttribute("data-testid"))).toEqual([
      "history-collection-title",
      "history-collection-agent",
      "history-collection-name",
    ]);
    expect(shrinkOf(name!)).toBe(1);
    expect(shrinkOf(title!) / shrinkOf(name!)).toBeGreaterThanOrEqual(STEP);
    expect(shrinkOf(agent!) / shrinkOf(title!)).toBeGreaterThanOrEqual(STEP);
    expect(line.className).toContain("overflow-hidden");
    const undatedLine = within(undated!).getByTestId("history-collection-line");
    expect(undatedLine.className.split(" ")).toEqual(
      expect.arrayContaining(["flex-1", "overflow-hidden"]),
    );
    expect(
      shrinkOf(within(undated!).getByTestId("history-collection-operation")) / shrinkOf(agent!),
    ).toBeGreaterThanOrEqual(STEP);
  });

  it("names the agent that approved a Collection's rules first, in the line's ink", () => {
    view({
      entries: [
        change(4, DAY - 2_000, BUDGET, "Budget", { rulesApprovedBy: "trip-agent" }),
        change(3, DAY - 3_000, BUDGET, "Budget", { rulesApprovedBy: null }),
      ],
    });
    const agents = screen.getAllByTestId("history-collection-agent");
    expect(agents.map((agent) => agent.textContent)).toEqual(["trip-agent", "Agent"]);
    expect(agents[0]!.className).not.toContain("text-agent");
    expect(agents[0]!.previousElementSibling!.getAttribute("data-testid")).toBe(
      "history-collection-title",
    );
  });

  it("titles a rules change in words and names its Collection, without an operation", () => {
    view({
      entries: [change(4, DAY - 2_000, GUESTS, "Guests", { rulesApprovedBy: "trip-agent" })],
    });
    const row = screen.getAllByRole("listitem").find((item) => item.dataset.historyKey)!;
    expect(row.querySelector('[data-testid="history-collection-title"]')!.textContent).toBe(
      "Changed fields and rules",
    );
    expect(row.querySelector('[data-testid="history-collection-name"]')!.textContent).toBe(
      "Guests",
    );
    expect(row.textContent).not.toContain("Fields and rules");
  });

  it("marks where the workspace started, not a version someone created", () => {
    view({ entries: [file("m-1"), workspaceStart] });
    const marker = screen
      .getAllByRole("listitem")
      .find((row) => row.dataset.testid === "history-version")!;
    expect(marker.textContent).toContain("Workspace created");
    expect(marker.textContent).not.toContain("Created version");
  });

  it("lists dated days in order, then one Date unknown heading with every undated change", () => {
    view({
      entries: [
        file("m-2"),
        change(5, null, GUESTS, "Guests", { sortAtMs: DAY - 1_000 }),
        file("m-1", { recordedAtMs: DAY - 2 * DAY_MS }),
        change(6, null, BUDGET, "Budget", { sortAtMs: null }),
        change(5, DAY - DAY_MS, BUDGET, "Budget"),
        change(4, null, BUDGET, "Budget", { sortAtMs: DAY - DAY_MS }),
      ],
    });
    expect(listOrder()).toEqual([
      `day:${dayKey(DAY)}`,
      "m-2",
      `day:${dayKey(DAY - DAY_MS)}`,
      `collection:${BUDGET}:5`,
      `day:${dayKey(DAY - 2 * DAY_MS)}`,
      "m-1",
      "day:Date unknown",
      `collection:${GUESTS}:5`,
      `collection:${BUDGET}:6`,
      `collection:${BUDGET}:4`,
    ]);
    expect(
      screen.getAllByTestId("engine-history-day-heading").at(-1)!.hasAttribute("datetime"),
    ).toBe(false);
    const guests = screen
      .getAllByRole("listitem")
      .find((row) => row.dataset.historyKey === `collection:${GUESTS}:5`)!;
    expect(guests.querySelector("time")).toBeNull();
    expect(guests.textContent).not.toContain("Date unknown");
    expect(guests.firstElementChild!.className.split(" ")).toContain("h-7");
    expect(screen.queryByRole("button", { name: "Open Collection History for Guests" })).toBeNull();
  });

  it("keeps older dated days above the Date unknown group as earlier pages load", () => {
    const props = {
      hasMore: true,
      loadingMore: false,
      onLoadMore: () => {},
      onOpenMoment: () => {},
    };
    const firstPage = [file("m-2"), change(6, null, BUDGET, "Budget", { sortAtMs: null })];
    const { rerender } = render(<EngineHistoryView entries={firstPage} {...props} />);
    expect(listOrder()).toEqual([
      `day:${dayKey(DAY)}`,
      "m-2",
      "day:Date unknown",
      `collection:${BUDGET}:6`,
    ]);
    rerender(
      <EngineHistoryView
        entries={[
          ...firstPage,
          change(5, DAY - DAY_MS, BUDGET, "Budget"),
          file("m-1", { recordedAtMs: DAY - 2 * DAY_MS }),
        ]}
        {...props}
        hasMore={false}
      />,
    );
    expect(listOrder()).toEqual([
      `day:${dayKey(DAY)}`,
      "m-2",
      `day:${dayKey(DAY - DAY_MS)}`,
      `collection:${BUDGET}:5`,
      `day:${dayKey(DAY - 2 * DAY_MS)}`,
      "m-1",
      "day:Date unknown",
      `collection:${BUDGET}:6`,
    ]);
  });
});

const DAY_MS = 24 * 60 * 60 * 1_000;

function dayKey(ms: number): string {
  const day = new Date(ms);
  return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
}

function listOrder(): string[] {
  return screen.getAllByRole("listitem").flatMap((row) => {
    if (row.dataset.historyKey) return [row.dataset.historyKey];
    const heading = row.querySelector('[data-testid="engine-history-day-heading"]');
    return heading ? [`day:${heading.getAttribute("datetime") ?? heading.textContent}`] : [];
  });
}

describe("History timeline changes", () => {
  const nova = { kind: "agent" as const, agentId: "nova", agentRunId: "run" };
  const agentEdit = (id: string, minutes: number): TimelineEntry =>
    file(id, {
      recordedAtMs: DAY - minutes * 60_000,
      agentAuthorName: "Nova",
      summary: "Updated plan.md",
      authors: [nova],
      authorPresentations: [{ group: "nova", hue: null, self: false }],
    });

  it("draws each change on one line: who, the file and its folder, then when", () => {
    view({ entries: [agentEdit("m-2", 0), file("m-1", { recordedAtMs: DAY - 3_600_000 })] });
    const [agent, local] = screen.getAllByTestId("engine-moment-open");
    expect(agent!.querySelector('[title="Nova"]')?.className).toContain("rounded");
    expect(agent!.querySelector('[title="Nova"]')?.className).not.toContain("rounded-full");
    expect(screen.getAllByTestId("engine-moment-source")[0]!.textContent).toBe("Nova");
    expect(local!.querySelector('[title="Edited outside dohc"] .lucide-file-pen')).not.toBeNull();
    expect(local!.textContent).toContain("plannotes");
    expect(within(local!).queryByTestId("engine-moment-summary")).toBeNull();
    expect(screen.getAllByTestId("engine-moment-source")[1]!.textContent).toBe(
      "Edited outside dohc",
    );
    expect(local!.lastElementChild!.tagName).toBe("TIME");
  });

  // jsdom has no layout, so this checks the parts that set who gives way:
  // the folder only takes leftover room and wraps out of a clipped line,
  // the actor shrinks before the name, and the name cuts in its middle.
  it("lets the file's name win its line: the folder goes first, then the actor, then the name's middle", () => {
    const row = (overrides: Partial<EngineMomentRecord>) => {
      cleanup();
      const moment = (
        file("m-1", {
          path: "work/clients/product-planning-notes.md",
          namedAuthor: { userId: "m", label: "Margaret Okonkwo-Fitzgerald" },
          ...overrides,
        }) as Extract<TimelineEntry, { kind: "file" }>
      ).moment;
      render(<HistoryRow moment={moment} context="workspace" onOpen={() => {}} />);
      return screen.getByTestId("engine-moment-open");
    };
    const open = row({});
    expect(open.getAttribute("title")).toBe("Open diff for work/clients/product-planning-notes.md");
    const line = within(open).getByTestId("engine-moment-line");
    expect(line.className.split(" ")).toEqual(
      expect.arrayContaining(["flex-wrap", "h-5", "overflow-hidden"]),
    );
    const actor = within(open).getByTestId("engine-moment-source");
    expect(actor.getAttribute("title")).toBe("Margaret Okonkwo-Fitzgerald");
    expect(shrinkOf(actor)).toBeGreaterThanOrEqual(STEP);
    expect(actor.className).not.toContain("max-w-");
    const start = within(open).getByText("product-planning-");
    expect(start.className).toContain("truncate");
    expect(within(open).getByText("notes").className).toContain("shrink-0");
    expect(open.textContent).not.toContain(".md");
    const folder = within(open).getByTestId("engine-moment-folder");
    expect(folder.textContent).toBe("work/clients");
    expect(folder.className.split(" ")).toEqual(
      expect.arrayContaining(["grow", "basis-6", "max-w-max", "truncate"]),
    );
    expect(folder.parentElement).toBe(line);
    expect(actor.parentElement!.parentElement).toBe(line);

    // A summary that does not name the file gives way first, cut at its end.
    const summarized = row({ summary: "Added the ferry times" });
    expect(within(summarized).getByText("product-planning-")).toBeTruthy();
    const summary = within(summarized).getByTestId("engine-moment-summary");
    expect(summary.textContent).toBe("Added the ferry times");
    expect(shrinkOf(summary) / shrinkOf(actor)).toBeGreaterThanOrEqual(STEP);
    expect(within(summarized).queryByTestId("engine-moment-folder")).toBeNull();

    const deleted = row({ operation: "delete" });
    const named = within(deleted).getByTestId("engine-moment-summary");
    expect(named.textContent).toBe("Deleted product-planning-notes");
    const [verb, fileName] = [...named.children];
    expect(verb!.textContent).toBe("Deleted ");
    expect(verb!.className.split(" ")).toEqual(
      expect.arrayContaining(["text-ellipsis", "whitespace-pre"]),
    );
    expect(shrinkOf(verb!) / shrinkOf(fileName!)).toBeGreaterThanOrEqual(STEP);
    // Its trailing space stays; `truncate`'s nowrap would drop it.
    expect(verb!.className).not.toContain("truncate");
    expect(fileName!.className).toContain("text-ink");
    expect(fileName!.textContent).toBe("product-planning-notes");
    const moved = row({ summary: "Moved product-planning-notes.md to the archive" });
    const [, , rest] = [...within(moved).getByTestId("engine-moment-summary").children];
    expect(rest!.textContent).toBe(" to the archive");
    expect(
      shrinkOf(rest!) /
        shrinkOf(within(moved).getByTestId("engine-moment-summary").firstElementChild!),
    ).toBeGreaterThanOrEqual(STEP);
  });

  it("folds an agent's edits to one file into one row that opens the newest and lists the rest", () => {
    const calls = view({
      entries: [agentEdit("m-3", 0), agentEdit("m-2", 5), agentEdit("m-1", 9)],
    });
    expect(screen.getAllByTestId("engine-moment-open")).toHaveLength(1);
    const head = screen.getByTestId("engine-moment-open");
    expect(head.lastElementChild!.tagName).toBe("TIME");
    expect(head.textContent).toMatch(/Nova.*plannotes/);
    const toggle = screen.getByTestId("engine-moment-run-toggle");
    expect(toggle.textContent).toBe("3 changes");
    expect(toggle.getAttribute("aria-label")).toBe("3 changes");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(screen.getByTestId("engine-moment-open"));
    expect(calls.open).toHaveBeenCalledWith("m-3", "notes/plan.md");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const rows = screen.getAllByTestId("engine-moment-open");
    expect(rows.map((row) => row.dataset.momentId)).toEqual(["m-3", "m-2", "m-1"]);
    fireEvent.click(rows[2]!);
    expect(calls.open).toHaveBeenLastCalledWith("m-1", "notes/plan.md");
  });

  it("folds quick edits to several files into one row that says who or where, how many, and the folder", () => {
    const record = (id: string, name: string, overrides: Partial<EngineMomentRecord> = {}) =>
      file(id, { path: `Itinerary/${name}.md`, origin: "ydoc", recordedAtMs: DAY, ...overrides });
    view({
      entries: [record("m-3", "Todai-ji"), record("m-2", "Byodo-in"), record("m-1", "Gion")],
    });
    const toggle = screen.getByTestId("engine-moment-group-toggle");
    expect(toggle.textContent).toMatch(/^Edited in dohc3 filesItinerary/);
    expect(toggle.lastElementChild!.tagName).toBe("TIME");
    fireEvent.click(toggle);
    expect(
      screen.getAllByTestId("engine-moment-open").map((row) => row.querySelector("time") !== null),
    ).toEqual([true, true, true]);
    cleanup();

    const maya = {
      authors: [{ kind: "named" as const, userId: "maya", grantId: "g", grantGeneration: 1 }],
      namedAuthor: { userId: "maya", label: "Maya" },
    };
    view({ entries: [record("m-2", "Todai-ji", maya), record("m-1", "Byodo-in", maya)] });
    expect(screen.getByTestId("engine-moment-group-toggle").textContent).toMatch(
      /^MayaEdited2 filesItinerary/,
    );
  });

  it("counts the oldest loaded pass or run as a lower bound while earlier changes remain", () => {
    // Main sends changes newest first, so a pass listed after the run is older.
    const pass = (id: string, minutes = 0) =>
      file(id, {
        correlationId: "import",
        path: `notes/${id}.md`,
        recordedAtMs: DAY - minutes * 60_000,
      });
    view({
      entries: [agentEdit("m-2", 0), agentEdit("m-1", 5), pass("p-2", 10), pass("p-1", 10)],
      hasMore: true,
    });
    expect(screen.getByTestId("engine-moment-run-toggle").textContent).toBe("2 changes");
    const count = screen
      .getByTestId("engine-moment-group-toggle")
      .querySelector("span.tabular-nums")!;
    expect(count.querySelector("[aria-hidden]")?.textContent).toBe("2+ files");
    expect(count.querySelector(".sr-only")?.textContent).toBe("2 or more files");
    cleanup();

    // An undated Collection change lists last, but the pass it follows in
    // main's order is still the oldest dated row, and the next page continues it.
    view({ entries: [change(4, null), pass("p-2", 10), pass("p-1", 10)], hasMore: true });
    expect(
      screen
        .getByTestId("engine-moment-group-toggle")
        .querySelector("span.tabular-nums [aria-hidden]")?.textContent,
    ).toBe("2+ files");
    cleanup();

    view({
      entries: [pass("p-2"), pass("p-1"), agentEdit("m-2", 0), agentEdit("m-1", 5)],
      hasMore: true,
    });
    const run = screen.getByTestId("engine-moment-run-toggle");
    expect(run.querySelector("[aria-hidden]")?.textContent).toBe("2+ changes");
    expect(run.getAttribute("aria-label")).toBe("2 or more changes");
    expect(run.getAttribute("title")).toBe("2 or more changes");
    expect(
      screen.getByTestId("engine-moment-group-toggle").querySelector("span.tabular-nums")!
        .textContent,
    ).toBe("2 files");
    cleanup();

    view({
      entries: [pass("p-2"), pass("p-1"), agentEdit("m-2", 0), agentEdit("m-1", 5)],
      hasMore: false,
    });
    expect(screen.getByTestId("engine-moment-run-toggle").getAttribute("aria-label")).toBe(
      "2 changes",
    );
  });

  it("marks the open change, and only it, as selected", () => {
    view({ entries: [file("m-2"), file("m-1")], openMomentId: "m-1" });
    const [other, open] = screen.getAllByTestId("engine-moment-open");
    expect(open!.getAttribute("aria-current")).toBe("true");
    expect(open!.className.split(" ")).toContain("bg-selected");
    expect(other!.hasAttribute("aria-current")).toBe(false);
    expect(other!.className.split(" ")).not.toContain("bg-selected");
  });

  it("marks a run's open edit on the run's row or under it", () => {
    view({ entries: [agentEdit("m-2", 0), agentEdit("m-1", 5)], openMomentId: "m-2" });
    const run = screen.getByTestId("engine-moment-run");
    expect(screen.getByTestId("engine-moment-open").getAttribute("aria-current")).toBe("true");
    expect(run.firstElementChild!.className.split(" ")).toContain("bg-selected");
  });

  const describedBy = (control: HTMLElement) => {
    const id = control.getAttribute("aria-describedby");
    return id === null ? null : document.getElementById(id)?.textContent;
  };

  it("marks a collapsed run that holds the open change, until it opens", () => {
    view({ entries: [agentEdit("m-2", 0), agentEdit("m-1", 5)], openMomentId: "m-1" });
    const row = screen.getByTestId("engine-moment-run").firstElementChild!;
    const toggle = screen.getByTestId("engine-moment-run-toggle");
    expect(row.className.split(" ")).toContain("bg-selected");
    expect(screen.getByTestId("engine-moment-open").hasAttribute("aria-current")).toBe(false);
    expect(describedBy(toggle)).toBe("Includes the open change");
    fireEvent.click(toggle);
    expect(row.className.split(" ")).not.toContain("bg-selected");
    expect(describedBy(toggle)).toBeNull();
    expect(screen.getAllByTestId("engine-moment-open")[1]!.getAttribute("aria-current")).toBe(
      "true",
    );
  });

  it("marks a collapsed pass that holds the open change, until it opens", () => {
    view({
      entries: [
        file("p-2", { correlationId: "pass" }),
        file("p-1", { correlationId: "pass", path: "notes/other.md" }),
      ],
      openMomentId: "p-1",
    });
    const toggle = screen.getByTestId("engine-moment-group-toggle");
    expect(toggle.className.split(" ")).toContain("bg-selected");
    expect(describedBy(toggle)).toBe("Includes the open change");
    fireEvent.click(toggle);
    expect(toggle.className.split(" ")).not.toContain("bg-selected");
    expect(screen.getAllByTestId("engine-moment-open")[1]!.getAttribute("aria-current")).toBe(
      "true",
    );
  });

  it("describes each change by what it did, who made it, and when", () => {
    view({
      entries: [
        agentEdit("m-3", 0),
        agentEdit("m-2", 5),
        file("m-1", {
          recordedAtMs: DAY - 3_600_000,
          namedAuthor: { userId: "sam", label: "Sam Rivera" },
          authors: [{ kind: "named", userId: "sam", grantId: "grant-sam", grantGeneration: 1 }],
        }),
      ],
    });
    fireEvent.click(screen.getByTestId("engine-moment-run-toggle"));
    const [newest, earlier, person] = screen.getAllByTestId("engine-moment-open").map(describedBy);
    expect(newest).toMatch(/^Updated plan, Agent Nova, /);
    expect(earlier).toMatch(/^Updated plan, Agent Nova, /);
    expect(earlier).not.toBe(newest);
    expect(person).toMatch(/^Edited plan, Sam Rivera, /);
  });

  it("in one file's History, leaves a bare Edited unsaid after a name that already says it", () => {
    const row = (overrides: Partial<EngineMomentRecord>) => {
      cleanup();
      const moment = (file("m-1", overrides) as Extract<TimelineEntry, { kind: "file" }>).moment;
      render(<HistoryRow moment={moment} context="file" onOpen={() => {}} />);
      const open = screen.getByTestId("engine-moment-open");
      return open.textContent!.slice(0, -open.querySelector("time")!.textContent!.length);
    };
    expect(row({})).toMatch(/Edited outside dohc$/);
    expect(row({ origin: "ydoc" })).toMatch(/Edited in dohc$/);
    expect(row({ summary: "Added the Sintra day trip" })).toMatch(
      /Edited outside dohcAdded the Sintra day trip$/,
    );
    expect(row({ operation: "delete" })).toMatch(/Edited outside dohcDeleted$/);
    expect(row({ origin: "sync" })).toMatch(/SyncEdited$/);
    expect(row({ origin: "ydoc", liveAuthorName: "Jun Park" })).toMatch(/Jun ParkEdited$/);
  });
});

describe("History timeline sources", () => {
  it("names the Collections a partial page is missing, and Try again reads again", () => {
    const calls = view({
      entries: [file("m-1")],
      unavailableSources: [
        { datasetId: BUDGET },
        { datasetId: "00000000-0000-4000-8000-000000000009" },
      ],
    });
    expect(screen.getByTestId("history-sources-unavailable").textContent).toBe(
      "dohc could not load changes from Budget and 1 more.",
    );
    fireEvent.click(screen.getByTestId("history-sources-retry"));
    expect(calls.retry).toHaveBeenCalledOnce();
    expect(screen.getByTestId("engine-moment-open")).toBeTruthy();
  });

  it("shows a Collection that did not load as a warning row", () => {
    view({ entries: [file("m-1")], unavailableSources: [{ datasetId: GUESTS }] });
    const words = screen.getByTestId("history-sources-unavailable-words");
    expect(words.textContent).toBe("dohc could not load Guests.");
    expect(words.className).not.toContain("truncate");
    const row = words.parentElement!;
    expect(row.className.split(" ")).toContain("text-ink");
    expect(row.className.split(" ")).not.toContain("h-7");
    expect(row.getAttribute("title")).toBe("dohc could not load changes from Guests.");
    expect(row.querySelector(".lucide-triangle-alert")!.getAttribute("class")).toContain(
      "text-warning",
    );
    const retry = screen.getByRole("button", { name: "Try again" });
    expect(retry.dataset.testid).toBe("history-sources-retry");
    expect(retry.className.split(" ")).toEqual(
      expect.arrayContaining(["border", "border-line", "min-h-6"]),
    );
    expect(screen.getByTestId("history-sources-unavailable").textContent).toBe(
      "dohc could not load changes from Guests.",
    );
  });

  it("shows the Collections the source limit left out as a band with its whole sentence", () => {
    view({ entries: [file("m-1")], omittedSources: 12, hasMore: true });
    const band = screen.getByTestId("history-sources-limit");
    expect(band.className.split(" ")).toEqual(
      expect.arrayContaining(["rounded-md", "bg-panel-2", "text-muted"]),
    );
    expect(band.getAttribute("title")).toBeNull();
    const words = within(band).getByTestId("history-sources-omitted");
    expect(words.textContent).toBe(
      "History includes 128 of 140 Collections. For another Collection, open it and choose History.",
    );
    expect(words.className).not.toContain("truncate");
    expect(words.className).not.toContain("sr-only");
    expect(words.getAttribute("aria-hidden")).toBeNull();
    expect(band.querySelector(".lucide-info")!.getAttribute("class")).toContain("text-subtle");
    expect(screen.queryByTestId("history-sources-retry")).toBeNull();
  });

  it("puts a Collection that did not load above the limit's band on a page with rows", () => {
    view({
      entries: [file("m-1")],
      unavailableSources: [{ datasetId: GUESTS }],
      omittedSources: 3,
    });
    const notice = screen.getByTestId("history-sources-notice");
    const band = within(notice).getByTestId("history-sources-limit");
    const warning = within(notice).getByTestId("history-sources-unavailable-words").parentElement!;
    expect([...notice.children]).toEqual([warning, band]);
    expect(within(warning).getByTestId("history-sources-retry")).toBeTruthy();
    expect(within(band).queryByRole("button")).toBeNull();
    expect(within(band).getByTestId("history-sources-omitted").textContent).toBe(
      "History includes 128 of 131 Collections. For another Collection, open it and choose History.",
    );
  });

  it("shows a Collection that did not load as History's failed state, not as empty History", () => {
    const calls = view({ unavailableSources: [{ datasetId: GUESTS }] });
    const state = screen.getByTestId("history-collections-unavailable");
    expect(state.textContent).toContain("dohc could not load changes from Guests.");
    expect(state.querySelector(".lucide-triangle-alert")!.getAttribute("class")).toContain(
      "text-danger",
    );
    expect(screen.queryByText("No changes yet.")).toBeNull();
    const retry = within(state).getByRole("button", { name: "Try again" });
    expect(retry.dataset.testid).toBe("history-sources-retry");
    expect(retry.className.split(" ")).toContain("min-h-8");
    fireEvent.click(retry);
    expect(calls.retry).toHaveBeenCalledOnce();
  });

  it("puts the Collections that did not load first and the ones left out under them", () => {
    view({ unavailableSources: [{ datasetId: GUESTS }], omittedSources: 3 });
    const failed = screen.getByText("dohc could not load changes from Guests.");
    const omitted = screen.getByText(/History includes 128 of 131 Collections\./);
    expect(failed.compareDocumentPosition(omitted) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(omitted.className).toContain("text-subtle");
    expect(screen.getByTestId("history-sources-retry")).toBeTruthy();
  });

  it("explains an empty page the limit left Collections out of, with no Try again", () => {
    view({ omittedSources: 3 });
    const state = screen.getByTestId("history-collections-unavailable");
    expect(state.textContent).toContain("History includes 128 of 131 Collections.");
    expect(state.querySelector(".lucide-info")!.getAttribute("class")).toContain("text-subtle");
    expect(state.querySelector(".lucide-triangle-alert")).toBeNull();
    expect(screen.queryByTestId("history-sources-retry")).toBeNull();
    expect(screen.queryByText("No changes yet.")).toBeNull();
  });

  it("says History is paused beside the Collections an empty paused page is missing", () => {
    const calls = view({ unavailableSources: [{ datasetId: GUESTS }], paused: true });
    const state = screen.getByTestId("history-collections-unavailable");
    expect(within(state).getByTestId("history-paused").textContent).toBe("History paused");
    expect(state.textContent).toContain("dohc could not load changes from Guests.");
    fireEvent.click(within(state).getByTestId("history-sources-retry"));
    expect(calls.retry).toHaveBeenCalledOnce();
  });

  it("says No changes yet only for a complete page", () => {
    view();
    const line = screen.getByText("No changes yet.");
    expect(line.parentElement!.textContent).toBe("No changes yet.");
    expect(line.previousElementSibling!.getAttribute("aria-hidden")).toBe("true");
    expect(screen.queryByTestId("history-sources-notice")).toBeNull();
  });

  it("groups consecutive multi-file edits from one agent run and offers Undo run when expanded", () => {
    const onUndoAgentRun = vi.fn();
    const runAuthor = (agentRunId: string) => ({
      kind: "agent" as const,
      agentId: "rover",
      onBehalfOf: "user-1",
      agentRunId,
    });
    view({
      onUndoAgentRun,
      entries: [
        file("m-4", {
          path: "notes/checklist.md",
          recordedAtMs: DAY,
          agentAuthorName: "Rover",
          authors: [runAuthor("run-1")],
        }),
        file("m-3", {
          path: "notes/budget.md",
          recordedAtMs: DAY - 60_000,
          agentAuthorName: "Rover",
          authors: [runAuthor("run-1")],
        }),
        file("m-2", {
          path: "notes/plan.md",
          recordedAtMs: DAY - 120_000,
          agentAuthorName: "Rover",
          authors: [runAuthor("run-1")],
        }),
        file("m-1", {
          path: "notes/other.md",
          recordedAtMs: DAY - 180_000,
          agentAuthorName: "Rover",
          authors: [runAuthor("run-0")],
        }),
      ],
    });

    const toggle = screen.getByTestId("engine-moment-group-toggle");
    expect(toggle.textContent).toContain("Rover");
    expect(toggle.textContent).toContain("Agent run");
    expect(toggle.textContent).toContain("3 files");
    expect(screen.queryByTestId("engine-moment-undo-run")).toBeNull();

    fireEvent.click(toggle);
    const undo = screen.getByTestId("engine-moment-undo-run");
    expect(undo.textContent).toContain("Undo run…");
    fireEvent.click(undo);
    expect(onUndoAgentRun).toHaveBeenCalledWith("run-1", "Rover");
  });

  it("hides Undo run when onUndoAgentRun is omitted and labels correlated undo passes", () => {
    view({
      entries: [
        file("r-2", {
          path: "notes/plan.md",
          origin: "restore",
          correlationId: "restore-agent-run-batch-1",
          summary: "Restored notes/plan.md",
          recordedAtMs: DAY,
        }),
        file("r-1", {
          path: "notes/checklist.md",
          origin: "restore",
          operation: "delete",
          correlationId: "restore-agent-run-batch-1",
          summary: "Restored notes/checklist.md",
          recordedAtMs: DAY - 1000,
        }),
      ],
    });
    const toggle = screen.getByTestId("engine-moment-group-toggle");
    expect(toggle.textContent).toContain("Undid agent run");
    expect(toggle.textContent).toContain("2 files");
    fireEvent.click(toggle);
    expect(screen.queryByTestId("engine-moment-undo-run")).toBeNull();
  });

  it("keeps distinct agent runs separate when a later run edits the same file", () => {
    const onUndoAgentRun = vi.fn();
    const runAuthor = (agentRunId: string) => ({
      kind: "agent" as const,
      agentId: "rover",
      onBehalfOf: "user-1",
      agentRunId,
    });
    view({
      onUndoAgentRun,
      entries: [
        file("m-3", {
          path: "notes/a.md",
          recordedAtMs: DAY,
          agentAuthorName: "Rover",
          authors: [runAuthor("run-2")],
        }),
        file("m-2", {
          path: "notes/a.md",
          recordedAtMs: DAY - 60_000,
          agentAuthorName: "Rover",
          authors: [runAuthor("run-1")],
        }),
        file("m-1", {
          path: "notes/b.md",
          recordedAtMs: DAY - 120_000,
          agentAuthorName: "Rover",
          authors: [runAuthor("run-1")],
        }),
      ],
    });

    const later = screen.getByTestId("engine-moment-run");
    expect(within(later).getByTestId("engine-moment-run-toggle").textContent).toBe("1 change");
    const toggle = screen.getByTestId("engine-moment-group-toggle");
    expect(toggle.textContent).toContain("Rover");
    expect(toggle.textContent).toContain("Agent run");
    expect(toggle.textContent).toContain("2 files");

    fireEvent.click(toggle);
    fireEvent.click(screen.getByTestId("engine-moment-undo-run"));
    expect(onUndoAgentRun).toHaveBeenCalledWith("run-1", "Rover");
    fireEvent.click(within(later).getByTestId("engine-moment-run-toggle"));
    fireEvent.click(within(later).getByTestId("engine-moment-undo-run"));
    expect(onUndoAgentRun).toHaveBeenLastCalledWith("run-2", "Rover");
  });

  it("shows Agent run and keeps Undo run on correlated multi-file captures from one run, and separates distinct runs sharing a correlationId", () => {
    const onUndoAgentRun = vi.fn();
    const runAuthor = (agentRunId: string) => ({
      kind: "agent" as const,
      agentId: "rover",
      onBehalfOf: "user-1",
      agentRunId,
    });
    view({
      onUndoAgentRun,
      entries: [
        file("m-3", {
          path: "notes/c.md",
          correlationId: "corr-shared",
          recordedAtMs: DAY,
          agentAuthorName: "Rover",
          authors: [runAuthor("run-2")],
        }),
        file("m-2", {
          path: "notes/b.md",
          correlationId: "corr-shared",
          recordedAtMs: DAY - 1000,
          agentAuthorName: "Rover",
          authors: [runAuthor("run-1")],
        }),
        file("m-1", {
          path: "notes/a.md",
          correlationId: "corr-shared",
          recordedAtMs: DAY - 2000,
          agentAuthorName: "Rover",
          authors: [runAuthor("run-1")],
        }),
      ],
    });

    const toggle = screen.getByTestId("engine-moment-group-toggle");
    expect(toggle.textContent).toContain("Agent run");
    expect(toggle.textContent).toContain("2 files");
    fireEvent.click(toggle);
    fireEvent.click(screen.getByTestId("engine-moment-undo-run"));
    expect(onUndoAgentRun).toHaveBeenCalledWith("run-1", "Rover");
  });

  it("offers Undo run on an agent run that made one change, keeping the change's own row", () => {
    const onUndoAgentRun = vi.fn();
    const calls = view({
      onUndoAgentRun,
      entries: [
        file("m-1", {
          path: "drawings/plan.excalidraw",
          summary: "Edited drawings/plan.excalidraw",
          agentAuthorName: "Rover",
          authors: [{ kind: "agent", agentId: "rover", onBehalfOf: "user-1", agentRunId: "run-1" }],
        }),
      ],
    });
    const run = screen.getByTestId("engine-moment-run");
    expect(within(run).getByTestId("engine-moment-summary").textContent).toContain("Edited");
    const toggle = within(run).getByTestId("engine-moment-run-toggle");
    expect(toggle.textContent).toBe("1 change");
    expect(toggle.getAttribute("aria-label")).toBe("1 change");
    expect(screen.queryByTestId("engine-moment-undo-run")).toBeNull();

    fireEvent.click(within(run).getByTestId("engine-moment-open"));
    expect(calls.open).toHaveBeenCalledWith("m-1", "drawings/plan.excalidraw");

    fireEvent.click(toggle);
    expect(screen.getAllByTestId("engine-moment-open")).toHaveLength(1);
    const undo = screen.getByTestId("engine-moment-undo-run");
    expect(undo.textContent).toContain("Undo run…");
    fireEvent.click(undo);
    expect(onUndoAgentRun).toHaveBeenCalledWith("run-1", "Rover");
  });

  it("keeps one change a plain row when it has no run or nothing can undo it", () => {
    const author = { kind: "agent" as const, agentId: "rover", onBehalfOf: "user-1" };
    view({
      onUndoAgentRun: vi.fn(),
      entries: [
        file("m-2", { path: "notes/a.md", agentAuthorName: "Rover", authors: [author] }),
        file("m-1", {
          path: "notes/b.md",
          origin: "restore",
          recordedAtMs: DAY - 60_000,
          authors: [{ ...author, agentRunId: "run-1" }],
        }),
      ],
    });
    expect(screen.getAllByTestId("engine-moment-open")).toHaveLength(2);
    expect(screen.queryByTestId("engine-moment-run-toggle")).toBeNull();
    cleanup();
    view({
      entries: [
        file("m-1", {
          agentAuthorName: "Rover",
          authors: [{ ...author, agentRunId: "run-1" }],
        }),
      ],
    });
    expect(screen.getByTestId("engine-moment-open")).toBeTruthy();
    expect(screen.queryByTestId("engine-moment-run-toggle")).toBeNull();
  });

  it("labels a single-file agent-run undo as Undid agent run", () => {
    view({
      entries: [
        file("r-1", {
          path: "notes/plan.md",
          origin: "restore",
          correlationId: "restore-agent-run-single",
          summary: "Restored notes/plan.md",
          recordedAtMs: DAY,
        }),
      ],
    });
    expect(screen.getByText("Undid agent run")).toBeTruthy();
  });

  it("folds a 3-file agent run into one Agent run group even when files 2 and 3 share a correlationId", () => {
    const onUndoAgentRun = vi.fn();
    const runAuthor = (agentRunId: string) => ({
      kind: "agent" as const,
      agentId: "rover",
      onBehalfOf: "user-1",
      agentRunId,
    });
    view({
      onUndoAgentRun,
      entries: [
        file("m-3", {
          path: "notes/c.md",
          correlationId: "corr-a",
          recordedAtMs: DAY,
          agentAuthorName: "Rover",
          authors: [runAuthor("run-mixed")],
        }),
        file("m-2", {
          path: "notes/b.md",
          correlationId: "corr-b",
          recordedAtMs: DAY - 1000,
          agentAuthorName: "Rover",
          authors: [runAuthor("run-mixed")],
        }),
        file("m-1", {
          path: "notes/a.md",
          correlationId: "corr-b",
          recordedAtMs: DAY - 2000,
          agentAuthorName: "Rover",
          authors: [runAuthor("run-mixed")],
        }),
      ],
    });
    const toggles = screen.getAllByTestId("engine-moment-group-toggle");
    expect(toggles).toHaveLength(1);
    expect(toggles[0]!.textContent).toContain("Agent run");
    expect(toggles[0]!.textContent).toContain("3 files");
    fireEvent.click(toggles[0]!);
    fireEvent.click(screen.getByTestId("engine-moment-undo-run"));
    expect(onUndoAgentRun).toHaveBeenCalledWith("run-mixed", "Rover");
  });

  it("offers Undo restore batch on expanded multi-file Undid agent run and Undid restore groups, and hides it when omitted", () => {
    const onUndoRestoreBatch = vi.fn();
    view({
      onUndoRestoreBatch,
      entries: [
        file("rev-2", {
          path: "notes/b.md",
          origin: "restore",
          correlationId: "reverse-agent-run-undo-batch-1",
          recordedAtMs: DAY,
        }),
        file("rev-1", {
          path: "notes/a.md",
          origin: "restore",
          correlationId: "reverse-agent-run-undo-batch-1",
          recordedAtMs: DAY - 500,
        }),
        file("undo-2", {
          path: "notes/b.md",
          origin: "restore",
          correlationId: "restore-agent-run-batch-1",
          recordedAtMs: DAY - 5_000,
        }),
        file("undo-1", {
          path: "notes/a.md",
          origin: "restore",
          correlationId: "restore-agent-run-batch-1",
          recordedAtMs: DAY - 5_500,
        }),
      ],
    });
    const toggles = screen.getAllByTestId("engine-moment-group-toggle");
    expect(toggles).toHaveLength(2);
    expect(toggles[0]!.textContent).toContain("Undid restore");
    expect(toggles[1]!.textContent).toContain("Undid agent run");

    fireEvent.click(toggles[0]!);
    fireEvent.click(screen.getByTestId("engine-moment-undo-restore-batch"));
    expect(onUndoRestoreBatch).toHaveBeenCalledWith("reverse-agent-run-undo-batch-1");

    fireEvent.click(toggles[1]!);
    const reverseButtons = screen.getAllByTestId("engine-moment-undo-restore-batch");
    fireEvent.click(reverseButtons[1]!);
    expect(onUndoRestoreBatch).toHaveBeenLastCalledWith("restore-agent-run-batch-1");
    cleanup();

    // Omitting onUndoRestoreBatch (e.g. received share) hides the button.
    view({
      entries: [
        file("undo-2", {
          path: "notes/b.md",
          origin: "restore",
          correlationId: "restore-agent-run-batch-1",
          recordedAtMs: DAY,
        }),
        file("undo-1", {
          path: "notes/a.md",
          origin: "restore",
          correlationId: "restore-agent-run-batch-1",
          recordedAtMs: DAY - 500,
        }),
      ],
    });
    fireEvent.click(screen.getByTestId("engine-moment-group-toggle"));
    expect(screen.queryByTestId("engine-moment-undo-restore-batch")).toBeNull();
  });

  it("renders a scope bar and scoped empty state with Show all history", () => {
    const onClearScope = vi.fn();
    view({
      entries: [file("m-1", { path: "apps/island/index.html", recordedAtMs: DAY })],
      scope: { pathPrefix: "apps/island", label: "Workshop Island" },
      onClearScope,
    });
    expect(screen.getByTestId("history-scope-label").textContent).toBe("Workshop Island");
    expect(screen.getByTestId("history-scope-label").getAttribute("title")).toBe("apps/island");
    fireEvent.click(screen.getByTestId("history-scope-clear"));
    expect(onClearScope).toHaveBeenCalledTimes(1);

    cleanup();
    view({
      entries: [],
      scope: { pathPrefix: "notes/guides" },
      onClearScope,
    });
    expect(screen.getByTestId("engine-history-empty-scope").textContent).toContain(
      "No changes in notes/guides yet.",
    );
    fireEvent.click(screen.getByTestId("history-scope-show-all"));
    expect(onClearScope).toHaveBeenCalledTimes(2);
  });
});
