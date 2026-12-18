// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DatabaseEditResult,
  DatabaseSnapshotResult,
  DohcDesktopBridge,
} from "../ipc/bridgeContract";
import { DatabaseStudioView } from "./DatabaseStudioView";
import { deferred } from "../testing/deferred";

const baseSnapshot: DatabaseSnapshotResult = {
  path: "imports/wallet.sqlite",
  tables: [
    {
      name: "wallet",
      columns: [
        { name: "id", type: "TEXT", primaryKey: true, nullable: false },
        { name: "amount", type: "INTEGER", nullable: false },
        { name: "category", type: "TEXT" },
      ],
      rows: [
        { id: "txn_001", amount: 42, category: "Food" },
        { id: "txn_002", amount: 10, category: "Transport" },
        { id: "txn_003", amount: null, category: "" },
      ],
      nextOffset: null,
    },
    {
      name: "notes",
      columns: [
        { name: "key", type: "TEXT", primaryKey: true },
        { name: "value", type: "TEXT" },
      ],
      rows: [{ key: "memo", value: "Quarter close" }],
      nextOffset: null,
    },
  ],
};

function cloneSnapshot(snapshot = baseSnapshot): DatabaseSnapshotResult {
  return JSON.parse(JSON.stringify(snapshot)) as DatabaseSnapshotResult;
}

function walletPage(category: string, path = baseSnapshot.path): DatabaseEditResult {
  return {
    path,
    table: "wallet",
    page: {
      offset: 0,
      rows: [
        { id: "txn_001", amount: 42, category },
        { id: "txn_002", amount: 10, category: "Transport" },
        { id: "txn_003", amount: null, category: "" },
      ],
      nextOffset: null,
    },
    version: 1,
  };
}

const bridgeMock = {
  readWorkspaceDatabase: vi.fn(async () => cloneSnapshot()),
  readWorkspaceDatabasePage: vi.fn(),
  applyDatabaseEdit: vi.fn<DohcDesktopBridge["applyDatabaseEdit"]>(async () =>
    walletPage("Groceries"),
  ),
};

function renderStudio() {
  return render(<DatabaseStudioView workspaceId="ws-1" path="imports/wallet.sqlite" />);
}

// Answers for the next writes, which the test settles in any order. One may
// settle before its write goes out behind an earlier write to the table, so
// each is handled from the start.
function writeAnswers(count: number) {
  const answers = Array.from({ length: count }, () => deferred<DatabaseEditResult>());
  for (const answer of answers) {
    void answer.promise.catch(() => undefined);
    bridgeMock.applyDatabaseEdit.mockImplementationOnce(() => answer.promise);
  }
  return answers;
}

const cell = (column: string, row: string) => screen.getByTestId(`db-cell-${column}-${row}`);
const editor = () => screen.getByTestId("db-cell-input") as HTMLInputElement;

const categoryEdit = (category: string) => ({
  workspaceId: "ws-1",
  relativePath: "imports/wallet.sqlite",
  edit: {
    table: "wallet",
    op: "update",
    pkColumn: "id",
    rowId: "txn_001",
    payload: { category },
  },
});

beforeEach(() => {
  vi.stubGlobal("dohcDesktop", bridgeMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("DatabaseStudioView", () => {
  it("shows a new value at once, and a failed write puts the old value back and reports it with Try again", async () => {
    const user = userEvent.setup();
    const write = deferred<DatabaseEditResult>();
    bridgeMock.applyDatabaseEdit.mockImplementationOnce(() => write.promise);
    const onError = vi.fn();
    render(
      <DatabaseStudioView workspaceId="ws-1" path="imports/wallet.sqlite" onError={onError} />,
    );
    await screen.findByTestId("db-cell-category-txn_001");

    await user.click(cell("category", "txn_001"));
    await user.clear(editor());
    await user.keyboard("Groceries{Enter}");
    expect(cell("category", "txn_001").textContent).toBe("Groceries");

    const failure = new Error("database is locked");
    await act(async () => write.reject(failure));
    expect(cell("category", "txn_001").textContent).toBe("Food");
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      "dohc could not save the change to the category column for id txn_001 in the wallet table.",
      failure,
      expect.any(Function),
      [
        "database-cell",
        "ws-1",
        "imports/wallet.sqlite",
        "wallet",
        "id",
        "txn_001",
        "category",
      ].join("\0"),
    );
    expect(screen.queryByTestId("db-edit-error")).toBeNull();

    const retry = deferred<DatabaseEditResult>();
    bridgeMock.applyDatabaseEdit.mockClear();
    bridgeMock.applyDatabaseEdit.mockImplementationOnce(() => retry.promise);
    act(() => (onError.mock.calls[0]![2] as () => void)());
    expect(bridgeMock.applyDatabaseEdit).toHaveBeenCalledWith(categoryEdit("Groceries"));
    expect(cell("category", "txn_001").textContent).toBe("Groceries");
    await act(async () => retry.resolve(walletPage("Groceries")));
    expect(cell("category", "txn_001").textContent).toBe("Groceries");
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("sends one write per table at a time, so an older write's answer never lands after a newer one's", async () => {
    const user = userEvent.setup();
    const [groceries, travel] = writeAnswers(2);
    renderStudio();
    await screen.findByTestId("db-cell-category-txn_001");

    await user.click(cell("category", "txn_001"));
    await user.clear(editor());
    await user.keyboard("Groceries{Enter}{Enter}");
    await user.clear(editor());
    await user.keyboard("Travel{Enter}");
    expect(bridgeMock.applyDatabaseEdit).toHaveBeenCalledTimes(1);

    await act(async () => travel!.resolve(walletPage("Travel")));
    await act(async () => groceries!.resolve(walletPage("Groceries")));
    await waitFor(() => expect(bridgeMock.applyDatabaseEdit).toHaveBeenCalledTimes(2));
    expect(bridgeMock.applyDatabaseEdit).toHaveBeenLastCalledWith(categoryEdit("Travel"));
    await waitFor(() => expect(cell("category", "txn_001").textContent).toBe("Travel"));
  });

  it("offers no editor in a database shared to read, and says why with one read-only mark", async () => {
    const user = userEvent.setup();
    render(<DatabaseStudioView workspaceId="ws-1" path="imports/wallet.sqlite" readOnly />);
    await screen.findByTestId("db-cell-category-txn_001");

    const mark = screen.getByTestId("db-read-only");
    expect(mark.textContent).toBe("Read-only");
    expect(mark.getAttribute("title")).toBe("This database is shared with you to read.");
    expect(mark.querySelector("svg")!.getAttribute("class")).toContain("lucide-lock");
    expect(screen.getByRole("grid", { name: "wallet" }).getAttribute("aria-readonly")).toBe("true");

    await user.click(cell("category", "txn_001"));
    expect(document.activeElement).toBe(cell("category", "txn_001"));
    await user.keyboard("{Enter}");
    await user.keyboard("{F2}");
    expect(screen.queryByTestId("db-cell-input")).toBeNull();
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(cell("category", "txn_002"));
    expect(cell("category", "txn_001").className).not.toContain("cursor-text");
    expect(bridgeMock.applyDatabaseEdit).not.toHaveBeenCalled();
  });
});
