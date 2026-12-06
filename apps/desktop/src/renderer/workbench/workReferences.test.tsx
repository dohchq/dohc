// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkReferenceView } from "../../ipc/bridgeContract";
import { peekVersionMismatchError } from "../../ipc/errorWords";
import { bridge } from "../bridge";
import {
  clearTransactionalRecordFocus,
  consumeTransactionalRecordFocus,
} from "../collections/transactionalRecordFocus";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { ChatMarkdown } from "./ChatMarkdown";
import { ChatHeader } from "./ChatsControls";
import { createWorkReferenceLinks, WorkReferences } from "./workReferences";

vi.mock("../bridge", () => ({ bridge: vi.fn() }));

afterEach(() => {
  cleanup();
  clearTransactionalRecordFocus();
  vi.useRealTimers();
});

const ref = (letter: string) => letter.repeat(43);
const chat = (reference: string): WorkReferenceView => ({
  reference,
  kind: "chat",
  label: "Trip",
  open: { to: "chat-channel", channel: "c-1" },
});
const handlers = (open = vi.fn(), failed = vi.fn()) => ({ open, failed });

describe("the work link store", () => {
  it("asks main once per batch of 64, for each link once while its answer is fresh", async () => {
    const describe = vi.fn(async (references: string[]) => references.map(chat));
    const links = createWorkReferenceLinks("ws", handlers(), describe);
    const many = Array.from({ length: 70 }, (_, at) => String(at).padStart(43, "x"));
    for (const reference of [...many, many[0]!]) links.want(reference);
    await vi.waitFor(() => expect(links.view(many[69]!)).toBeDefined());
    expect(describe.mock.calls.map(([batch]) => batch.length)).toEqual([64, 6]);
    links.want(many[0]!);
    await Promise.resolve();
    expect(describe).toHaveBeenCalledTimes(2);
  });

  it("reads a link again once its answer is old", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const describe = vi.fn(async (references: string[]) => references.map(chat));
    const links = createWorkReferenceLinks("ws", handlers(), describe);
    links.want(ref("A"));
    await vi.waitFor(() => expect(links.view(ref("A"))).toBeDefined());
    vi.setSystemTime(Date.now() + 30_001);
    links.want(ref("A"));
    await vi.waitFor(() => expect(describe).toHaveBeenCalledTimes(2));
  });

  it("drops an answer and an open after the workspace changes", async () => {
    let answer!: (views: WorkReferenceView[]) => void;
    const open = vi.fn();
    const links = createWorkReferenceLinks(
      "ws",
      handlers(open),
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    links.want(ref("A"));
    await vi.waitFor(() => expect(answer).toBeDefined());
    links.dispose();
    answer([chat(ref("A"))]);
    await Promise.resolve();
    expect(links.view(ref("A"))).toBeUndefined();
    await links.open(ref("A"));
    expect(open).not.toHaveBeenCalled();
  });

  it("asks again after a failed read", async () => {
    const describe = vi
      .fn()
      .mockRejectedValueOnce(new Error("engine stopped"))
      .mockImplementation(async (references: string[]) => references.map(chat));
    const links = createWorkReferenceLinks("ws", handlers(), describe);
    links.want(ref("A"));
    await vi.waitFor(() => expect(describe).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    links.want(ref("A"));
    await vi.waitFor(() => expect(links.view(ref("A"))).toBeDefined());
  });

  it("opens only the newest click when an older one is answered last", async () => {
    const answers = new Map<string, (views: WorkReferenceView[]) => void>();
    const open = vi.fn();
    const links = createWorkReferenceLinks(
      "ws",
      handlers(open),
      ([reference]) => new Promise((resolve) => answers.set(reference!, resolve)),
    );
    const first = links.open(ref("A"));
    const second = links.open(ref("B"), "tab");
    answers.get(ref("B"))!([{ ...chat(ref("B")), open: { to: "chat-channel", channel: "c-2" } }]);
    await second;
    answers.get(ref("A"))!([chat(ref("A"))]);
    await first;
    expect(open.mock.calls).toEqual([[{ to: "chat-channel", channel: "c-2" }, "tab"]]);
  });

  it("keeps a click's newer answer when an older read of the same link answers last", async () => {
    let older!: (views: WorkReferenceView[]) => void;
    const describe = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            older = resolve;
          }),
      )
      .mockImplementation(async (references: string[]) =>
        references.map((reference) => ({ ...chat(reference), label: "Trip 2026" })),
      );
    const links = createWorkReferenceLinks("ws", handlers(), describe);
    links.want(ref("A"));
    await vi.waitFor(() => expect(older).toBeDefined());
    await links.open(ref("A"));
    older([chat(ref("A"))]);
    await Promise.resolve();
    expect(links.view(ref("A"))?.label).toBe("Trip 2026");
  });

  it("says when a click cannot be read, and Try again opens it", async () => {
    const error = new Error("engine stopped");
    const describe = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockImplementation(async (references: string[]) => references.map(chat));
    const open = vi.fn();
    const failed = vi.fn();
    const links = createWorkReferenceLinks("ws", handlers(open, failed), describe);
    await links.open(ref("A"), "tab");
    expect(open).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledWith(error, expect.any(Function));
    failed.mock.calls[0]![1]();
    await vi.waitFor(() =>
      expect(open).toHaveBeenCalledWith({ to: "chat-channel", channel: "c-1" }, "tab"),
    );
  });
});

describe("a work link in a chat message", () => {
  function renderLinks(body: string, views: WorkReferenceView[]) {
    const open = vi.fn();
    const links = createWorkReferenceLinks("ws", handlers(open), async (references) =>
      views.filter((view) => references.includes(view.reference)),
    );
    const view = render(
      <WorkReferences.Provider value={links}>
        <ChatMarkdown body={body} candidates={[]} testId="body" onOpenPath={vi.fn()} />
      </WorkReferences.Provider>,
    );
    return { view, open };
  }

  it("shows a chat by name and opens it", async () => {
    const { view, open } = renderLinks(`See @[work:${ref("A")}] **now**`, [chat(ref("A"))]);
    const chip = await waitFor(() => view.getByRole("button", { name: "Open Trip" }));
    expect(chip.dataset.testid).toBe("body-work-link");
    await act(async () => chip.click());
    await waitFor(() => expect(open).toHaveBeenCalledWith({ to: "chat-channel", channel: "c-1" }));
  });

  it("opens the chip in a tab with the middle button", async () => {
    const { view, open } = renderLinks(`@[work:${ref("A")}]`, [chat(ref("A"))]);
    const chip = await waitFor(() => view.getByRole("button", { name: "Open Trip" }));
    expect(fireEvent.mouseDown(chip, { button: 1 })).toBe(false);
    fireEvent(chip, new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
    await waitFor(() =>
      expect(open).toHaveBeenCalledExactlyOnceWith({ to: "chat-channel", channel: "c-1" }, "tab"),
    );
  });

  it("names a file by its basename and a thread without a title as Thread", async () => {
    const { view } = renderLinks(`@[work:${ref("A")}] and @[work:${ref("B")}]`, [
      {
        reference: ref("A"),
        kind: "file",
        label: "Trip/plan.md",
        open: { to: "file", path: "Trip/plan.md" },
      },
      { reference: ref("B"), kind: "thread", label: "", open: { to: "chat", thread: "t-1" } },
    ]);
    await waitFor(() => view.getByRole("button", { name: "Open plan.md" }));
    expect(view.getByRole("button", { name: "Open Thread" })).toBeTruthy();
  });

  it("reads a link again when it is opened, so a click follows a rename", async () => {
    const views = [
      {
        reference: ref("A"),
        kind: "file" as const,
        label: "plan.md",
        open: { to: "file" as const, path: "plan.md" },
      },
    ];
    const { view, open } = renderLinks(`@[work:${ref("A")}]`, views);
    await waitFor(() => view.getByRole("button", { name: "Open plan.md" }));
    views[0] = { ...views[0]!, label: "trip.md", open: { to: "file", path: "trip.md" } };
    await act(async () => view.getByRole("button", { name: "Open plan.md" }).click());
    await waitFor(() => expect(open).toHaveBeenCalledWith({ to: "file", path: "trip.md" }));
    expect(view.getByRole("button", { name: "Open trip.md" })).toBeTruthy();
  });

  it("opens a link whose first read failed once it is read", async () => {
    const open = vi.fn();
    const describe = vi
      .fn()
      .mockRejectedValueOnce(new Error("engine stopped"))
      .mockImplementation(async (references: string[]) => references.map(chat));
    const links = createWorkReferenceLinks("ws", handlers(open), describe);
    const view = render(
      <WorkReferences.Provider value={links}>
        <ChatMarkdown
          body={`@[work:${ref("A")}]`}
          candidates={[]}
          testId="body"
          onOpenPath={vi.fn()}
        />
      </WorkReferences.Provider>,
    );
    await waitFor(() => expect(describe).toHaveBeenCalledTimes(1));
    await act(async () => view.getByRole("button", { name: "Open link" }).click());
    await waitFor(() => expect(open).toHaveBeenCalledWith({ to: "chat-channel", channel: "c-1" }));
    expect(view.getByRole("button", { name: "Open Trip" })).toBeTruthy();
  });

  it("shows work this workspace cannot see as unavailable, with nothing to open", async () => {
    const { view } = renderLinks(`@[work:${ref("A")}]`, [
      { reference: ref("A"), kind: null, label: "", open: null },
    ]);
    await waitFor(() =>
      expect(view.getByTestId("body-work-link").textContent).toContain("Unavailable"),
    );
    expect(view.getByTestId("body-work-link").dataset.missing).toBe("true");
    expect(view.queryByRole("button")).toBeNull();
  });

  it("reads an unavailable link again while it shows, so work that syncs later opens", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const views: WorkReferenceView[] = [{ reference: ref("A"), kind: null, label: "", open: null }];
    const { view } = renderLinks(`@[work:${ref("A")}]`, views);
    await vi.waitFor(() =>
      expect(view.getByTestId("body-work-link").textContent).toContain("Unavailable"),
    );
    views[0] = chat(ref("A"));
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    await vi.waitFor(() => expect(view.getByRole("button", { name: "Open Trip" })).toBeTruthy());
  });

  it("reads a link whose first read failed again while it shows", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const describe = vi
      .fn()
      .mockRejectedValueOnce(new Error("engine stopped"))
      .mockImplementation(async (references: string[]) => references.map(chat));
    const links = createWorkReferenceLinks("ws", handlers(), describe);
    const view = render(
      <WorkReferences.Provider value={links}>
        <ChatMarkdown
          body={`@[work:${ref("A")}]`}
          candidates={[]}
          testId="body"
          onOpenPath={vi.fn()}
        />
      </WorkReferences.Provider>,
    );
    await vi.waitFor(() => expect(describe).toHaveBeenCalledTimes(1));
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    await vi.waitFor(() => expect(view.getByRole("button", { name: "Open Trip" })).toBeTruthy());
  });

  it("opens a link in a thread's header, which is not itself a button", async () => {
    const open = vi.fn();
    const links = createWorkReferenceLinks("ws", handlers(open), async (references) =>
      references.map(chat),
    );
    const view = render(
      <WorkReferences.Provider value={links}>
        <ChatHeader label={`Plans live in @[work:${ref("A")}]`} testId="thread" />
      </WorkReferences.Provider>,
    );
    await act(async () =>
      (await waitFor(() => view.getByRole("button", { name: "Open Trip" }))).click(),
    );
    await waitFor(() => expect(open).toHaveBeenCalledWith({ to: "chat-channel", channel: "c-1" }));
  });

  it("leaves text that only looks like a link alone", () => {
    const { view } = renderLinks("`@[work:" + ref("A") + "]` and @[work:short]", []);
    expect(view.queryByTestId("body-work-link")).toBeNull();
  });

  it("peeks a Page lazily on focus without fetching on mount, and drops stale peeks on workspace switch", async () => {
    let resolvePage!: (value: { text: string; truncated: boolean }) => void;
    const readWorkspaceText = vi.fn(
      () =>
        new Promise<{ text: string; truncated: boolean }>((resolve) => {
          resolvePage = resolve;
        }),
    );
    const getCollection = vi.fn();
    vi.mocked(bridge).mockReturnValue({
      readWorkspaceText,
      getCollection,
    } as unknown as ReturnType<typeof bridge>);
    const pageView: WorkReferenceView = {
      reference: ref("P"),
      kind: "file",
      label: "plans/trip.md",
      open: { to: "file", path: "plans/trip.md" },
    };
    const linksA = createWorkReferenceLinks("ws-a", handlers(), async () => [pageView]);
    const linksB = createWorkReferenceLinks("ws-b", handlers(), async () => [
      { reference: ref("P"), kind: null, label: "", open: null },
    ]);
    const view = render(
      <WorkspaceSessionProvider workspaceId="ws-a">
        <WorkReferences.Provider value={linksA}>
          <ChatMarkdown
            body={`See @[work:${ref("P")}]`}
            candidates={[]}
            testId="body"
            onOpenPath={vi.fn()}
          />
        </WorkReferences.Provider>
      </WorkspaceSessionProvider>,
    );
    const chip = await waitFor(() => view.getByRole("button", { name: "Open trip.md" }));
    expect(chip.getAttribute("title")).toBeNull();
    expect(chip.parentElement?.className).toContain("max-w-full");
    expect(chip.parentElement?.className).toContain("min-w-0");
    expect(readWorkspaceText).not.toHaveBeenCalled();

    fireEvent.focus(chip);
    await waitFor(() => expect(readWorkspaceText).toHaveBeenCalledTimes(1));
    resolvePage({
      text: "---\ntitle: Kyoto Trip\n---\n\n# Kyoto Trip\n\nFlights leave **Friday** morning.",
      truncated: false,
    });
    const card = await waitFor(() => view.getByTestId("work-ref-peek-card"));
    await waitFor(() => expect(card.textContent).toContain("Flights leave Friday morning."));
    expect(card.textContent).toContain("Kyoto Trip");
    expect(card.textContent).toContain("plans");
    expect(getCollection).not.toHaveBeenCalled();

    // Workspace switch retires in-flight peeks and never leaks workspace A data into B.
    fireEvent.blur(chip);
    let resolveLate!: (value: { text: string; truncated: boolean }) => void;
    readWorkspaceText.mockImplementationOnce(
      () =>
        new Promise<{ text: string; truncated: boolean }>((resolve) => {
          resolveLate = resolve;
        }),
    );
    fireEvent.focus(chip);
    await waitFor(() => expect(readWorkspaceText).toHaveBeenCalledTimes(2));
    view.rerender(
      <WorkspaceSessionProvider workspaceId="ws-b">
        <WorkReferences.Provider value={linksB}>
          <ChatMarkdown
            body={`See @[work:${ref("P")}]`}
            candidates={[]}
            testId="body"
            onOpenPath={vi.fn()}
          />
        </WorkReferences.Provider>
      </WorkspaceSessionProvider>,
    );
    resolveLate({ text: "Secret from workspace A", truncated: false });
    await Promise.resolve();
    expect(view.queryByText(/Secret from workspace A/)).toBeNull();
  });

  it("peeks a Document Collection record with Collection name, summary fields, and excerpt", async () => {
    const readWorkspaceText = vi.fn(async () => ({
      text: "---\nid: rec_1\ntitle: Book hotel\nstatus: Doing\nowner: usr_secret_123\n---\n\nNear Kyoto station.",
      truncated: false,
    }));
    const getCollection = vi.fn(async () => ({
      path: "Trip/Tasks",
      objectId: "col-1",
      status: "valid",
      reasons: [],
      recordCount: 4,
      schema: {
        name: "Trip tasks",
        description: null,
        fields: [
          { name: "title", type: "text" },
          { name: "status", type: "select", options: ["Todo", "Doing"] },
          { name: "owner", type: "person" },
        ],
        views: [],
      },
    }));
    vi.mocked(bridge).mockReturnValue({
      readWorkspaceText,
      getCollection,
    } as unknown as ReturnType<typeof bridge>);
    const recordView: WorkReferenceView = {
      reference: ref("R"),
      kind: "record",
      label: "Trip/Tasks/book-hotel.md",
      open: { to: "file", path: "Trip/Tasks/book-hotel.md" },
    };
    const links = createWorkReferenceLinks("ws", handlers(), async () => [recordView]);
    const view = render(
      <WorkspaceSessionProvider workspaceId="ws">
        <WorkReferences.Provider value={links}>
          <ChatMarkdown
            body={`Check @[work:${ref("R")}]`}
            candidates={[]}
            testId="body"
            onOpenPath={vi.fn()}
          />
        </WorkReferences.Provider>
      </WorkspaceSessionProvider>,
    );
    const chip = await waitFor(() => view.getByRole("button", { name: "Open book-hotel.md" }));
    fireEvent.focus(chip);
    const card = await waitFor(() => view.getByTestId("work-ref-peek-card"));
    await waitFor(() => expect(card.textContent).toContain("Near Kyoto station."));
    expect(card.textContent).toContain("Book hotel");
    expect(card.textContent).toContain("Trip tasks");
    expect(card.textContent).toContain("Doing");
    expect(card.textContent).not.toContain("usr_secret_123");
  });

  it("peeks a file link inside a Document Collection folder as a record with Collection name and fields", async () => {
    const readWorkspaceText = vi.fn(async () => ({
      text: "---\nid: rec_2\nName: Reserve ryokan\nstatus: Doing\n---\n\nCheck late check-in.",
      truncated: false,
    }));
    const getCollection = vi.fn(async () => ({
      path: "Tasks",
      objectId: "col-tasks",
      status: "valid",
      reasons: [],
      recordCount: 2,
      schema: {
        name: "Trip tasks",
        description: null,
        fields: [
          { name: "Name", type: "text" },
          { name: "status", type: "select", options: ["Todo", "Doing"] },
        ],
        views: [],
      },
    }));
    vi.mocked(bridge).mockReturnValue({
      readWorkspaceText,
      getCollection,
    } as unknown as ReturnType<typeof bridge>);
    const fileInCollection: WorkReferenceView = {
      reference: ref("C"),
      kind: "file",
      label: "Tasks/Reserve ryokan.md",
      open: { to: "file", path: "Tasks/Reserve ryokan.md" },
    };
    const links = createWorkReferenceLinks(
      "ws",
      { ...handlers(), isCollectionFolder: (folder) => folder === "Tasks" },
      async () => [fileInCollection],
    );
    const view = render(
      <WorkspaceSessionProvider workspaceId="ws">
        <WorkReferences.Provider value={links}>
          <ChatMarkdown
            body={`See @[work:${ref("C")}]`}
            candidates={[]}
            testId="body"
            onOpenPath={vi.fn()}
          />
        </WorkReferences.Provider>
      </WorkspaceSessionProvider>,
    );
    const chip = await waitFor(() => view.getByRole("button", { name: "Open Reserve ryokan.md" }));
    fireEvent.focus(chip);
    const card = await waitFor(() => view.getByTestId("work-ref-peek-card"));
    await waitFor(() => expect(card.textContent).toContain("Check late check-in."));
    expect(card.textContent).toContain("Reserve ryokan");
    expect(card.textContent).toContain("Trip tasks");
    expect(card.textContent).toContain("Doing");
    expect(getCollection).toHaveBeenCalledWith({ workspaceId: "ws", collectionPath: "Tasks" });
  });

  it("retires an open Page peek when the active version scope changes", async () => {
    const readWorkspaceText = vi.fn(async () => ({
      text: "---\ntitle: Main Plan\n---\n\nMain-only secret notes.",
      truncated: false,
    }));
    vi.mocked(bridge).mockReturnValue({
      readWorkspaceText,
    } as unknown as ReturnType<typeof bridge>);
    const mainLinks = createWorkReferenceLinks(
      "ws",
      handlers(),
      async () => [
        {
          reference: ref("V"),
          kind: "file",
          label: "plans/main.md",
          open: { to: "file", path: "plans/main.md" },
        },
      ],
      "1",
    );
    const draftLinks = createWorkReferenceLinks(
      "ws",
      handlers(),
      async () => [{ reference: ref("V"), kind: null, label: "", open: null }],
      "2",
    );
    const view = render(
      <WorkspaceSessionProvider workspaceId="ws">
        <WorkReferences.Provider value={mainLinks}>
          <ChatMarkdown
            body={`See @[work:${ref("V")}]`}
            candidates={[]}
            testId="body"
            onOpenPath={vi.fn()}
          />
        </WorkReferences.Provider>
      </WorkspaceSessionProvider>,
    );
    const chip = await waitFor(() => view.getByRole("button", { name: "Open main.md" }));
    fireEvent.focus(chip);
    const card = await waitFor(() => view.getByTestId("work-ref-peek-card"));
    await waitFor(() => expect(card.textContent).toContain("Main-only secret notes."));

    view.rerender(
      <WorkspaceSessionProvider workspaceId="ws">
        <WorkReferences.Provider value={draftLinks}>
          <ChatMarkdown
            body={`See @[work:${ref("V")}]`}
            candidates={[]}
            testId="body"
            onOpenPath={vi.fn()}
          />
        </WorkReferences.Provider>
      </WorkspaceSessionProvider>,
    );
    await waitFor(() => expect(view.queryByText(/Main-only secret notes/)).toBeNull());
    await waitFor(() => expect(view.getByText("Unavailable")).toBeTruthy());
  });

  it("peeks an App with title and origin, and shows Unavailable when access is revoked or app root mismatches", async () => {
    const getSitePackage = vi.fn(async () => ({
      root: "Workouts",
      title: "Workout tracker",
      authority: { kind: "workspace" as const },
    }));
    const readWorkspaceText = vi.fn();
    vi.mocked(bridge).mockReturnValue({
      getSitePackage,
      readWorkspaceText,
    } as unknown as ReturnType<typeof bridge>);
    let currentViews: WorkReferenceView[] = [
      {
        reference: ref("M"),
        kind: "app",
        label: "Workouts",
        open: { to: "app", path: "Workouts" },
      },
    ];
    const links = createWorkReferenceLinks("ws", handlers(), async () => currentViews);
    const view = render(
      <WorkspaceSessionProvider workspaceId="ws">
        <WorkReferences.Provider value={links}>
          <ChatMarkdown
            body={`Open @[work:${ref("M")}]`}
            candidates={[]}
            testId="body"
            onOpenPath={vi.fn()}
          />
        </WorkReferences.Provider>
      </WorkspaceSessionProvider>,
    );
    const chip = await waitFor(() => view.getByRole("button", { name: "Open Workouts" }));
    fireEvent.focus(chip);
    const card = await waitFor(() => view.getByTestId("work-ref-peek-card"));
    await waitFor(() => expect(card.textContent).toContain("Workout tracker"));
    expect(card.textContent).toContain("Workspace app");

    // Revoke access before next hover: re-verify collapses to Unavailable with no content read.
    fireEvent.blur(chip);
    currentViews = [{ reference: ref("M"), kind: null, label: "", open: null }];
    getSitePackage.mockClear();
    fireEvent.focus(chip);
    const nextCard = await waitFor(() => view.getByTestId("work-ref-peek-card"));
    await waitFor(() => expect(nextCard.textContent).toContain("Unavailable"));
    expect(getSitePackage).not.toHaveBeenCalled();
    expect(readWorkspaceText).not.toHaveBeenCalled();
  });

  it("shows declaredCollections in app peeks with folder disambiguation and +N more overflow", async () => {
    const getSitePackage = vi.fn(async () => ({
      root: "Budget",
      title: "Family budget",
      authority: { kind: "workspace" as const },
      declaredCollections: {
        datasetPaths: [
          "Expenses/dataset.json",
          "Travel/Expenses/dataset.json",
          "Accounts/dataset.json",
          "Receipts/dataset.json",
        ],
        collectionPaths: ["Notes"],
      },
    }));
    vi.mocked(bridge).mockReturnValue({
      getSitePackage,
    } as unknown as ReturnType<typeof bridge>);
    const links = createWorkReferenceLinks("ws", handlers(), async () => [
      {
        reference: ref("D"),
        kind: "app",
        label: "Budget",
        open: { to: "app", path: "Budget" },
        versionId: "main",
      },
    ]);
    const view = render(
      <WorkspaceSessionProvider workspaceId="ws">
        <WorkReferences.Provider value={links}>
          <ChatMarkdown
            body={`Check @[work:${ref("D")}]`}
            candidates={[]}
            testId="body"
            onOpenPath={vi.fn()}
          />
        </WorkReferences.Provider>
      </WorkspaceSessionProvider>,
    );
    const chip = await waitFor(() => view.getByRole("button", { name: "Open Budget" }));
    fireEvent.focus(chip);
    const card = await waitFor(() => view.getByTestId("work-ref-peek-card"));
    await waitFor(() => expect(card.textContent).toContain("Family budget"));
    expect(getSitePackage).toHaveBeenCalledWith({
      workspaceId: "ws",
      path: "Budget",
      includeDeclaredCollections: true,
      expectedVersionId: "main",
    });
    expect(card.textContent).toContain("Accounts");
    expect(card.textContent).toContain("Expenses");
    expect(card.textContent).toContain("+2 more");
  });

  it("peeks transactional Collection and record WorkRefs, enforces permissions, and arms focus only when open succeeds", async () => {
    const dataset = vi.fn(async (payload: { action: string; input?: unknown }) => {
      if (payload.action === "describe") {
        return {
          kind: "description",
          dataset: {
            datasetId: "ds-1",
            name: "Expenses",
            revision: 3,
            revisionSha256: "a".repeat(64),
            archived: false,
            tables: [
              {
                tableId: "tbl-1",
                name: "Receipts",
                primaryKeyFieldId: "f-id",
                fields: [
                  { fieldId: "f-id", name: "ID", type: "number", required: true },
                  { fieldId: "f-title", name: "Merchant", type: "text", required: true },
                  { fieldId: "f-amount", name: "Amount", type: "number", required: false },
                  { fieldId: "f-secret", name: "Internal", type: "text", required: false },
                ],
              },
            ],
            operations: [
              {
                operationId: "op-read",
                name: "list",
                label: "List",
                tableId: "tbl-1",
                kind: "read",
                readOnly: true,
                fieldIds: ["f-id", "f-title", "f-amount"],
              },
            ],
          },
        };
      }
      return {
        kind: "invoked",
        result: {
          rows: [
            {
              id: 42,
              version: 1,
              values: {
                "f-id": 42,
                "f-title": "Kyoto Rail",
                "f-amount": 180,
                "f-secret": "HIDDEN_SECRET",
              },
            },
          ],
          nextCursor: null,
        },
      };
    });
    vi.mocked(bridge).mockReturnValue({
      dataset,
    } as unknown as ReturnType<typeof bridge>);

    const recordView: WorkReferenceView = {
      reference: ref("T"),
      kind: "data",
      label: "Expenses",
      open: {
        to: "data",
        datasetPath: "Expenses/dataset.json",
        tableId: "tbl-1",
        datasetId: "ds-1",
        recordKey: "42",
      },
    };
    const open = vi.fn(() => true);
    const links = createWorkReferenceLinks("ws", handlers(open), async () => [recordView]);
    const view = render(
      <WorkspaceSessionProvider workspaceId="ws">
        <WorkReferences.Provider value={links}>
          <ChatMarkdown
            body={`Receipt @[work:${ref("T")}]`}
            candidates={[]}
            testId="body"
            onOpenPath={vi.fn()}
          />
        </WorkReferences.Provider>
      </WorkspaceSessionProvider>,
    );
    const chip = await waitFor(() => view.getByRole("button", { name: "Open Expenses" }));
    fireEvent.focus(chip);
    const card = await waitFor(() => view.getByTestId("work-ref-peek-card"));
    await waitFor(() => expect(card.textContent).toContain("Kyoto Rail"));
    expect(card.textContent).toContain("Receipts");
    expect(card.textContent).toContain("180");
    expect(card.textContent).not.toContain("HIDDEN_SECRET");
    expect(dataset).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "describe",
        datasetPath: "Expenses/dataset.json",
        expectedDatasetId: "ds-1",
      }),
    );

    // Click arms transactionalRecordFocus when open succeeds.
    await act(async () => chip.click());
    expect(open).toHaveBeenCalledWith(recordView.open);
    expect(
      consumeTransactionalRecordFocus({
        workspaceId: "ws",
        datasetPath: "Expenses/dataset.json",
        tableId: "tbl-1",
        datasetId: "ds-1",
      }),
    ).toMatchObject({ lookup: { kind: "key", recordKey: "42" } });

    // When open returns false (e.g. MAX_OPEN_TABS), focus is NOT armed.
    open.mockReturnValueOnce(false);
    await act(async () => chip.click());
    expect(
      consumeTransactionalRecordFocus({
        workspaceId: "ws",
        datasetPath: "Expenses/dataset.json",
        tableId: "tbl-1",
        datasetId: "ds-1",
      }),
    ).toBeNull();
  });

  it("shows Try again for transient WorkRef peek failures and Unavailable for version mismatch or refusal", async () => {
    const readWorkspaceText = vi
      .fn()
      .mockRejectedValueOnce(new Error("The workspace engine is not running."))
      .mockResolvedValueOnce({ text: "# Recovered\n\nFresh text.", truncated: false })
      .mockRejectedValueOnce(peekVersionMismatchError());
    vi.mocked(bridge).mockReturnValue({
      readWorkspaceText,
    } as unknown as ReturnType<typeof bridge>);

    const pageView: WorkReferenceView = {
      reference: ref("E"),
      kind: "file",
      label: "notes.md",
      open: { to: "file", path: "notes.md" },
      versionId: "ver-1",
    };
    const links = createWorkReferenceLinks("ws", handlers(), async () => [pageView]);
    const view = render(
      <WorkspaceSessionProvider workspaceId="ws">
        <WorkReferences.Provider value={links}>
          <ChatMarkdown
            body={`Read @[work:${ref("E")}]`}
            candidates={[]}
            testId="body"
            onOpenPath={vi.fn()}
          />
        </WorkReferences.Provider>
      </WorkspaceSessionProvider>,
    );
    const chip = await waitFor(() => view.getByRole("button", { name: "Open notes.md" }));
    fireEvent.focus(chip);
    const card = await waitFor(() => view.getByTestId("work-ref-peek-card"));
    await waitFor(() => expect(view.getByTestId("peek-read-error")).toBeTruthy());
    expect(card.getAttribute("role")).toBe("region");

    const retry = view.getByRole("button", { name: "Try again", hidden: true });
    retry.focus();
    fireEvent.click(retry);
    await waitFor(() => expect(card.textContent).toContain("Fresh text."));
    expect(card.getAttribute("role")).toBe("tooltip");
    expect(document.activeElement).toBe(chip);

    // Version mismatch collapses cleanly to Unavailable with no Try again button.
    fireEvent.blur(chip);
    fireEvent.focus(chip);
    const mismatchCard = await waitFor(() => view.getByTestId("work-ref-peek-card"));
    await waitFor(() => expect(mismatchCard.textContent).toContain("Unavailable"));
    expect(view.queryByRole("button", { name: "Try again", hidden: true })).toBeNull();
  });

  it("omits generated Record ID fields from transactional record and Collection peeks", async () => {
    const datasetMock = vi.fn(async (req: { action: string }) => {
      if (req.action === "describe") {
        return {
          kind: "description",
          dataset: {
            datasetId: "ds-gen",
            name: "Workout log",
            revision: 1,
            revisionSha256: "b".repeat(64),
            tables: [
              {
                tableId: "tbl-log",
                name: "Workout log",
                primaryKeyFieldId: "f-rid",
                fields: [
                  {
                    fieldId: "f-rid",
                    name: "Record ID",
                    type: "text",
                    required: true,
                    unique: true,
                    generated: "record-id",
                  },
                  { fieldId: "f-name", name: "Name", type: "text", required: true, unique: false },
                  {
                    fieldId: "f-notes",
                    name: "Notes",
                    type: "text",
                    required: false,
                    unique: false,
                  },
                ],
              },
            ],
            operations: [
              {
                operationId: "op-read",
                name: "list",
                label: "List",
                tableId: "tbl-log",
                kind: "read",
                access: "owner",
                readOnly: true,
                fieldIds: ["f-rid", "f-name", "f-notes"],
              },
            ],
          },
        };
      }
      if (req.action === "invoke") {
        return {
          kind: "invoked",
          result: {
            rows: [
              {
                id: "0196f8c0-1111-7000-8000-000000000001",
                version: 1,
                values: {
                  "f-rid": "0196f8c0-1111-7000-8000-000000000001",
                  "f-name": "Morning run",
                  "f-notes": "5k tempo",
                },
              },
            ],
            nextCursor: null,
          },
        };
      }
      return { kind: "refused", code: "bad", message: "bad" };
    });
    vi.mocked(bridge).mockReturnValue({
      dataset: datasetMock,
    } as unknown as ReturnType<typeof bridge>);

    const colView: WorkReferenceView = {
      reference: ref("F"),
      kind: "data",
      label: "Workout log",
      open: {
        to: "data",
        datasetPath: "Workout log/dataset.json",
        tableId: "tbl-log",
        datasetId: "ds-gen",
      },
    };
    const recView: WorkReferenceView = {
      reference: ref("G"),
      kind: "data",
      label: "Morning run",
      open: {
        to: "data",
        datasetPath: "Workout log/dataset.json",
        tableId: "tbl-log",
        datasetId: "ds-gen",
        recordKey: '"0196f8c0-1111-7000-8000-000000000001"',
      },
    };
    const links = createWorkReferenceLinks("ws", handlers(), async () => [colView, recView]);
    const view = render(
      <WorkspaceSessionProvider workspaceId="ws">
        <WorkReferences.Provider value={links}>
          <ChatMarkdown
            body={`See @[work:${ref("F")}] and @[work:${ref("G")}]`}
            candidates={[]}
            testId="body"
            onOpenPath={vi.fn()}
          />
        </WorkReferences.Provider>
      </WorkspaceSessionProvider>,
    );

    const colChip = await waitFor(() => view.getByRole("button", { name: "Open Workout log" }));
    fireEvent.focus(colChip);
    const colCard = await waitFor(() => view.getByTestId("work-ref-peek-card"));
    await waitFor(() => expect(colCard.textContent).toContain("Name, Notes"));
    expect(colCard.textContent).not.toContain("Record ID");
    fireEvent.blur(colChip);

    const recChip = view.getByRole("button", { name: "Open Morning run" });
    fireEvent.focus(recChip);
    const recCard = await waitFor(() => view.getByTestId("work-ref-peek-card"));
    await waitFor(() => expect(recCard.textContent).toContain("Morning run"));
    expect(recCard.textContent).toContain("5k tempo");
    expect(recCard.textContent).not.toContain("0196f8c0-1111-7000-8000-000000000001");
  });
});
