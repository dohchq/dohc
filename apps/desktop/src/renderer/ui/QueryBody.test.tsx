// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { Profiler, useEffect, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred, type Deferred } from "../../testing/deferred";
import { useWorkspaceQuery, type WorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession, WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { QueryBody } from "./QueryBody";
import { REVEAL_MS, SLOW_MS, STALL_MS } from "./useShownAfter";

type Files = readonly string[];

let now = 0;
let reads: Deferred<Files>[] = [];
let query: WorkspaceQuery<Files>;
let rowMounts = 0;

beforeEach(() => {
  now = 0;
  reads = [];
  rowMounts = 0;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(performance, "now").mockImplementation(() => now);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function pass(ms: number) {
  act(() => {
    now += ms;
    vi.advanceTimersByTime(ms);
  });
}

async function answer(files: Files) {
  await act(async () => reads.at(-1)!.resolve(files));
}

async function fail() {
  await act(async () => reads.at(-1)!.reject(new Error("unreadable")));
}

async function readAgain() {
  await act(async () => {
    void query.retry();
  });
}

function Rows(props: { files: Files }) {
  useEffect(() => {
    rowMounts += 1;
  }, []);
  return props.files.map((name) => <p key={name}>{name}</p>);
}

function Folder(props: { folder: string }) {
  query = useWorkspaceQuery(useWorkspaceSession(), {
    key: props.folder,
    load: () => {
      const read = deferred<Files>();
      reads.push(read);
      return read.promise;
    },
  });
  return (
    <QueryBody
      query={query}
      isEmpty={(files) => files.length === 0}
      empty={<p>No files.</p>}
      retryTestId="retry"
      retryWords="Could not read."
      pending={{ label: "Loading files…", slow: "Reading.", stalled: "Still reading." }}
    >
      {(files) => <Rows files={files} />}
    </QueryBody>
  );
}

function open(folder = "a", onCommit?: () => void) {
  const wrap = (node: ReactNode) => (
    <Profiler id="body" onRender={() => onCommit?.()}>
      <WorkspaceSessionProvider workspaceId="w">{node}</WorkspaceSessionProvider>
    </Profiler>
  );
  const view = render(wrap(<Folder folder={folder} />));
  return { switchTo: (next: string) => view.rerender(wrap(<Folder folder={next} />)) };
}

const row = () => screen.queryByTestId("retry");
const tryAgain = () =>
  within(screen.getByTestId("retry")).getByRole("button", { name: "Try again" });
const status = () => screen.queryByRole("status");
const empty = () => screen.queryByText("No files.");

describe("QueryBody", () => {
  it("waits on the first read, then shows empty only after a read worked", async () => {
    open();
    expect(status()?.textContent).toBe("Loading files…");
    expect(status()?.className).not.toContain("animation-delay");
    expect(empty()).toBeNull();
    await answer([]);
    expect(empty()).not.toBeNull();
    expect(status()).toBeNull();
    expect(row()).toBeNull();
  });

  it("takes a falsy value as a value", () => {
    render(
      <QueryBody
        query={{ value: 0, pending: false, error: null, retry: () => undefined }}
        isEmpty={() => false}
        empty="empty"
        retryTestId="retry"
        pending={{ stalled: "Still reading." }}
      >
        {(count) => `count ${count}`}
      </QueryBody>,
    );
    expect(screen.getByText("count 0")).not.toBeNull();
  });

  it("keeps the row and focus through a retry that fails, and never says empty", async () => {
    open();
    await answer([]);
    await readAgain();
    expect(empty()).not.toBeNull();
    await fail();
    expect(row()).not.toBeNull();
    expect(empty()).toBeNull();

    tryAgain().focus();
    await act(async () => fireEvent.click(tryAgain()));
    expect(row()).not.toBeNull();
    expect(status()?.textContent).toBe("Loading files…");
    expect(empty()).toBeNull();
    expect(document.activeElement).toBe(tryAgain());
    await fail();
    expect(status()).toBeNull();
    expect(document.activeElement).toBe(tryAgain());

    await act(async () => fireEvent.click(tryAgain()));
    await answer([]);
    expect(row()).toBeNull();
    expect(empty()).not.toBeNull();
  });

  it("keeps a failure standing while a read started elsewhere runs", async () => {
    open();
    await fail();
    await readAgain();
    expect(row()).not.toBeNull();
    expect(status()?.textContent).toBe("Loading files…");
    await answer(["Budget.md"]);
    expect(row()).toBeNull();
    expect(screen.getByText("Budget.md")).not.toBeNull();
  });

  it("keeps a failure after an empty read standing while a read started elsewhere runs", async () => {
    open();
    await answer([]);
    await readAgain();
    await fail();
    await readAgain();
    expect(row()).not.toBeNull();
    expect(empty()).toBeNull();
    expect(status()?.textContent).toBe("Loading files…");
  });

  it("over items, shows the retry's pending line only once the wait passes 150 ms", async () => {
    open();
    await answer(["Budget.md"]);
    await readAgain();
    await fail();
    expect(row()).not.toBeNull();

    await act(async () => fireEvent.click(tryAgain()));
    pass(REVEAL_MS - 1);
    expect(status()).toBeNull();
    await answer(["Budget.md", "Receipts"]);
    expect(status()).toBeNull();
    expect(row()).toBeNull();

    await readAgain();
    await fail();
    tryAgain().focus();
    await act(async () => fireEvent.click(tryAgain()));
    pass(REVEAL_MS);
    expect(document.activeElement).toBe(tryAgain());
    expect(status()?.className).toContain("px-2 py-1");
    expect(status()?.className).toContain("[animation-delay:0ms]!");
    expect(status()?.className).not.toContain("flex-1");
    expect(rowMounts).toBe(1);
  });

  it("over items, keeps a line that has shown through another press", async () => {
    open();
    await answer(["Budget.md"]);
    await readAgain();
    await fail();
    await act(async () => fireEvent.click(tryAgain()));
    pass(STALL_MS);
    const line = status();
    expect(line?.textContent).toBe("Loading files…Still reading.");
    await act(async () => fireEvent.click(tryAgain()));
    expect(status()).toBe(line);
    expect(status()?.textContent).toBe("Loading files…");
  });

  it("starts the steps over when Try again is pressed at the stall", async () => {
    open();
    await fail();
    await act(async () => fireEvent.click(tryAgain()));
    pass(STALL_MS);
    expect(status()?.textContent).toBe("Loading files…Still reading.");
    await act(async () => fireEvent.click(tryAgain()));
    expect(status()?.textContent).toBe("Loading files…");
    pass(SLOW_MS);
    expect(status()?.textContent).toBe("Loading files…Reading.");
  });

  it("drops the row at once when the key changes during a retry that never answers", async () => {
    const folder = open("a");
    await fail();
    await act(async () => fireEvent.click(tryAgain()));
    folder.switchTo("b");
    expect(row()).toBeNull();
    expect(status()?.textContent).toBe("Loading files…");
    await answer([]);
    expect(empty()).not.toBeNull();
    expect(row()).toBeNull();
  });

  it("starts a new key's read at the label alone, though the old read had stalled", async () => {
    const commits: string[] = [];
    const folder = open("a", () => commits.push(status()?.textContent ?? ""));
    pass(STALL_MS);
    expect(status()?.textContent).toBe("Loading files…Still reading.");
    commits.length = 0;
    folder.switchTo("b");
    await act(async () => undefined);
    expect(commits).toContain("Loading files…");
    expect(commits.filter((text) => text.includes("Still reading."))).toEqual([]);
    pass(SLOW_MS);
    expect(status()?.textContent).toBe("Loading files…Reading.");
  });

  it("drops the row for a new owner that is already reading", () => {
    const body = (state: { pending: boolean; error: unknown; retry: () => unknown }) => (
      <QueryBody
        query={{ value: undefined, ...state }}
        isEmpty={() => false}
        empty="empty"
        retryTestId="retry"
        pending={{ stalled: "Still reading." }}
      >
        {() => "files"}
      </QueryBody>
    );
    const first = () => undefined;
    const view = render(body({ pending: false, error: new Error("unreadable"), retry: first }));
    view.rerender(body({ pending: true, error: null, retry: first }));
    expect(row()).not.toBeNull();
    view.rerender(body({ pending: true, error: null, retry: () => undefined }));
    expect(row()).toBeNull();
  });

  it("drops the row when a newer read works, though the pressed read never answers", async () => {
    open();
    await fail();
    await act(async () => fireEvent.click(tryAgain()));
    const pressed = reads.at(-1)!;
    await readAgain();
    await answer(["Budget.md"]);
    expect(row()).toBeNull();
    await act(async () => pressed.resolve(["late"]));
    expect(screen.queryByText("late")).toBeNull();
  });

  it("shows no row on a later refresh after a pressed retry worked", async () => {
    open();
    await fail();
    await act(async () => fireEvent.click(tryAgain()));
    await answer(["Budget.md"]);
    await readAgain();
    expect(row()).toBeNull();
    expect(status()).toBeNull();
    expect(screen.getByText("Budget.md")).not.toBeNull();
  });
});
