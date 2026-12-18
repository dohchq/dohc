// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { Profiler, useEffect, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred, type Deferred } from "../../testing/deferred";
import { useWorkspaceQuery, type WorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession, WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { QueryBody } from "./QueryBody";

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
});
