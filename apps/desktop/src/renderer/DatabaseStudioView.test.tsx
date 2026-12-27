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
  ],
};

function walletPage(category: string): DatabaseEditResult {
  return {
    path: baseSnapshot.path,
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
  readWorkspaceDatabase: vi.fn(async () => structuredClone(baseSnapshot)),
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
  it("sorts text and previews naturally, keeping ties in source order and NULL last", async () => {
    const user = userEvent.setup();
    const snapshot = structuredClone(baseSnapshot);
    snapshot.tables[0]!.rows = [
      { id: "a", amount: -2, category: "Task 10" },
      { id: "b", amount: 3, category: null },
      { id: "c", amount: null, category: { preview: "Task 2" } },
      { id: "d", amount: -10, category: "task 2" },
    ];
    bridgeMock.readWorkspaceDatabase.mockResolvedValueOnce(snapshot);
    renderStudio();
    const ids = () => screen.getAllByTestId(/^db-cell-id-/).map((cell) => cell.textContent);
    const category = await screen.findByTestId("db-sort-category");
    await user.click(category);
    expect(ids()).toEqual(["c", "d", "a", "b"]);
    await user.click(category);
    expect(ids()).toEqual(["a", "c", "d", "b"]);

    await user.click(screen.getByTestId("db-sort-amount"));
    expect(ids()).toEqual(["d", "a", "b", "c"]);
  });

  it("does not use a possibly lossy decoded text key to select a row", async () => {
    const user = userEvent.setup();
    const snapshot = structuredClone(baseSnapshot);
    snapshot.tables[0]!.rows[0]!.id = { preview: "\uFFFD" };
    bridgeMock.readWorkspaceDatabase.mockResolvedValueOnce(snapshot);
    renderStudio();
    await user.click(await screen.findByText("Food"));
    expect(screen.queryByTestId("db-cell-input")).toBeNull();
  });

  it("edits just the selected row when a primary key holds both numeric and text 1", async () => {
    const user = userEvent.setup();
    const snapshot = structuredClone(baseSnapshot);
    const table = snapshot.tables[0]!;
    table.columns[0]!.type = "BLOB";
    table.rows[0]!.id = 1;
    table.rows[1]!.id = "1";
    bridgeMock.readWorkspaceDatabase.mockResolvedValueOnce(snapshot);
    renderStudio();
    await user.click(await screen.findByText("Food"));
    expect(editor().value).toBe("Food");
    await user.keyboard("s{Enter}");
    expect(bridgeMock.applyDatabaseEdit.mock.calls[0]?.[0].edit.rowId).toBe(1);
  });

  it("uses the unshadowed key supplied by SQLite and keeps a numeric edit numeric", async () => {
    const user = userEvent.setup();
    const snapshot = structuredClone(baseSnapshot);
    const table = snapshot.tables[0]!;
    table.columns.push({ name: "RowID", type: "INTEGER" });
    table.columns[1]!.type = "BLOB";
    table.rowIdColumn = "_rowid_";
    table.rows.forEach((row, index) => Object.assign(row, { RowID: 7, _rowid_: index + 1 }));
    bridgeMock.readWorkspaceDatabase.mockResolvedValueOnce(snapshot);
    renderStudio();
    await user.click(await screen.findByTestId("db-cell-amount-txn_001"));
    await user.clear(editor());
    await user.keyboard("19{Enter}");
    expect(bridgeMock.applyDatabaseEdit.mock.calls[0]?.[0].edit).toMatchObject({
      pkColumn: "_rowid_",
      rowId: 1,
      payload: { amount: 19 },
    });
  });

  it("keeps previews and multiline text out of the single-line editor while literal labels remain editable", async () => {
    const user = userEvent.setup();
    const snapshot = structuredClone(baseSnapshot);
    snapshot.tables[0]!.rows[0]!.category = { preview: "<blob 1 bytes>" };
    snapshot.tables[0]!.rows[1]!.category = "line one\nline two";
    snapshot.tables[0]!.rows[2]!.category = "<blob 1 bytes>";
    bridgeMock.readWorkspaceDatabase.mockResolvedValueOnce(snapshot);
    renderStudio();
    await screen.findByTestId("db-cell-category-txn_001");
    expect(cell("category", "txn_001").textContent).toBe("<blob 1 bytes>");
    for (const id of ["txn_001", "txn_002"]) {
      await user.click(cell("category", id));
      expect(screen.queryByTestId("db-cell-input")).toBeNull();
    }
    await user.click(cell("category", "txn_003"));
    expect(editor().value).toBe("<blob 1 bytes>");
  });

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
        JSON.stringify(["id", "txn_001"]),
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
