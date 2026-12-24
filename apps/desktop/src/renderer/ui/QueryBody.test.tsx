// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred, type Deferred } from "../../testing/deferred";
import { useWorkspaceQuery, type WorkspaceQuery } from "../workspace/useWorkspaceQuery";
import { useWorkspaceSession, WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { QueryBody } from "./QueryBody";

type Files = readonly string[];

let reads: Deferred<Files>[] = [];
let query: WorkspaceQuery<Files>;

beforeEach(() => {
  reads = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(performance, "now").mockReturnValue(0);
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

function Folder() {
  query = useWorkspaceQuery(useWorkspaceSession(), {
    key: "a",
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
      {(files) => files.map((name) => <p key={name}>{name}</p>)}
    </QueryBody>
  );
}

function open() {
  render(
    <WorkspaceSessionProvider workspaceId="w">
      <Folder />
    </WorkspaceSessionProvider>,
  );
}

const row = () => screen.queryByTestId("retry");
const tryAgain = () =>
  within(screen.getByTestId("retry")).getByRole("button", { name: "Try again" });
const status = () => screen.queryByRole("status");
const empty = () => screen.queryByText("No files.");

describe("QueryBody", () => {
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
