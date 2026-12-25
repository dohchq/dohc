// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { DatasetDescription } from "@dohc/security-contract/dataset";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { hearListAccount, resetListAccountForTests } from "../listAccount";
import type { TransactionalCollectionPageProps } from "../TransactionalCollectionPage";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { CanvasVisible } from "../ui/CanvasTopLayer";
import { SharedCanvasList } from "./SharedCanvasList";

const backend = vi.hoisted(() => ({
  dataset: vi.fn(),
  onCollectionRecordsChanged: vi.fn(() => () => {}),
}));
const page = vi.hoisted(() => ({ props: null as TransactionalCollectionPageProps | null }));
vi.mock("../bridge", () => ({ bridge: () => backend }));
vi.mock("../TransactionalCollectionPage", () => ({
  TransactionalCollectionPage: (props: TransactionalCollectionPageProps) => {
    page.props = props;
    return <div data-testid="records" />;
  },
}));

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const operation = (n: number, kind: "read" | "edit") => ({
  operationId: id(n),
  tableId: id(2),
  name: kind,
  label: kind,
  kind,
  access: "owner" as const,
  readOnly: kind === "read",
  fieldIds: [id(3)],
});
const stock: DatasetDescription = {
  datasetId: id(1),
  name: "Stock",
  revision: 1,
  revisionSha256: "a".repeat(64),
  tables: [
    {
      tableId: id(2),
      name: "Prints",
      fields: [{ fieldId: id(3), name: "Name", type: "text", required: true, unique: false }],
    },
  ],
  operations: [operation(4, "read"), operation(5, "edit")],
};
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  page.props = null;
  resetListAccountForTests();
});

const change = {
  workspaceId: "received",
  datasetId: id(1),
  revision: 1,
  revisionSha256: stock.revisionSha256,
  operationId: id(5),
  input: {},
  idempotencyKey: "change-1",
};
function show(writable: boolean, onTitle = vi.fn()) {
  const list = (revision: number, canvasShown = true) => (
    <WorkspaceSessionProvider workspaceId="received">
      <CanvasVisible.Provider value={canvasShown}>
        <SharedCanvasList
          workspaceId="received"
          placementId="card-1"
          datasetId={id(1)}
          tableId={id(2)}
          writable={writable}
          compact={false}
          revision={revision}
          since={Number.MAX_SAFE_INTEGER}
          looked={0}
          grant={undefined}
          follows
          report={vi.fn()}
          onTitle={onTitle}
        />
      </CanvasVisible.Provider>
    </WorkspaceSessionProvider>
  );
  const view = render(list(0));
  return {
    refresh: (revision: number) => view.rerender(list(revision)),
    canvas: (shown: boolean) => view.rerender(list(0, shown)),
  };
}
const described = (extra: object = {}) => ({
  kind: "description",
  dataset: { ...stock, datasetPath: null },
  ...extra,
});

it("reads and changes a granted list by its id through the share, never by a path", async () => {
  backend.dataset.mockImplementation(async (request: { action: string }) =>
    request.action === "describe"
      ? { kind: "description", dataset: { ...stock, datasetPath: null } }
      : { kind: "invoked", result: [], revision: 1, replayed: false },
  );
  const onTitle = vi.fn();
  show(true, onTitle);
  await screen.findByTestId("records");
  expect(backend.dataset).toHaveBeenCalledWith({
    workspaceId: "received",
    datasetId: id(1),
    action: "describe",
  });
  await waitFor(() => expect(onTitle).toHaveBeenCalledWith("Prints"));
  // The page offers what the relay listed for this person's grant.
  expect(page.props!.dataset.operations.map((op) => op.operationId)).toEqual([id(4), id(5)]);
  const change = {
    workspaceId: "received",
    datasetId: id(1),
    revision: 1,
    revisionSha256: stock.revisionSha256,
    operationId: id(5),
    input: {},
    idempotencyKey: "change-1",
  };
  await act(() => page.props!.invoke(change, new AbortController().signal));
  expect(backend.dataset).toHaveBeenLastCalledWith({ ...change, action: "invoke", account: null });
  expect(JSON.stringify(backend.dataset.mock.calls)).not.toContain("datasetPath");
});

it("sends a change for its account after the list stops taking changes of its kind", async () => {
  const hear = (expired: boolean, answer: number) =>
    act(async () =>
      hearListAccount({ account: "A", expired, relay: "relay.test", changes: 1, answer }, true),
    );
  await hear(false, 1);
  backend.dataset.mockResolvedValue({
    kind: "description",
    dataset: { ...stock, datasetPath: null, operations: [operation(4, "read")] },
  });
  show(true);
  await screen.findByTestId("records");
  // With the session out main answers at once. A read would wait here for the next sign-in.
  await hear(true, 2);
  backend.dataset.mockResolvedValue({
    kind: "refused",
    code: "other_account",
    message: "Sign in again to save this.",
    nothingSent: true,
  });
  void page.props!.invoke(change, new AbortController().signal).catch(() => {});
  await act(async () => {});
  expect(backend.dataset).toHaveBeenLastCalledWith({ ...change, action: "invoke", account: "A" });
});

it("offers no changes on a share below Edit, even when the grant lists one", async () => {
  backend.dataset.mockResolvedValue({
    kind: "description",
    dataset: { ...stock, datasetPath: null },
  });
  show(false);
  await screen.findByTestId("records");
  expect(page.props!.dataset.operations.map((op) => op.operationId)).toEqual([id(4)]);
});

it("shows no rows once the owner removes the grant, and the list again after a Refresh", async () => {
  backend.dataset.mockResolvedValue(described());
  const { refresh } = show(true);
  await screen.findByTestId("records");
  backend.dataset.mockRejectedValue(new Error("Not found."));
  refresh(1);
  await screen.findByText("This list can't be shown.");
  expect(screen.queryByTestId("records")).toBeNull();
  backend.dataset.mockResolvedValue(described());
  refresh(2);
  await screen.findByTestId("records");
  // The page's own Refresh describes the list again, and then reads its rows again.
  const shown = page.props!.recordsVersion!;
  const calls = backend.dataset.mock.calls.length;
  await act(async () => page.props!.onRefresh!());
  await waitFor(() => expect(page.props!.recordsVersion).toBe(shown + 1));
  expect(backend.dataset.mock.calls.length).toBe(calls + 1);
});

it("offers no changes on this computer's saved copy of the list", async () => {
  const copy = { offline: true, savedAtMs: 5 };
  backend.dataset.mockResolvedValue(described({ copy }));
  show(true);
  await screen.findByTestId("records");
  expect(page.props!.copy).toEqual(copy);
  expect(page.props!.dataset.operations.map((op) => op.operationId)).toEqual([id(4)]);
});

it("keeps a list hidden after a failed read until a new read answers", async () => {
  backend.dataset.mockResolvedValue(described());
  const onTitle = vi.fn();
  const { refresh } = show(true, onTitle);
  await screen.findByTestId("records");
  backend.dataset.mockRejectedValue(new Error("Not found."));
  refresh(1);
  await screen.findByText("This list can't be shown.");
  // The title goes with the rows.
  await waitFor(() => expect(onTitle).toHaveBeenLastCalledWith(""));
  let answer!: (value: unknown) => void;
  backend.dataset.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  refresh(2);
  await waitFor(() => expect(answer).toBeDefined());
  // While the new read is out, the list it replaced stays hidden.
  expect(screen.queryByTestId("records")).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("This list can't be shown.");
  await act(async () => answer(described()));
  await screen.findByTestId("records");
});

it("takes a saved copy from a change's answer, and not from one a newer read replaced", async () => {
  const copy = { offline: true, savedAtMs: 5 };
  const offline = { kind: "invoked", result: [], revision: 1, replayed: false, copy };
  let answer!: (value: unknown) => void;
  backend.dataset.mockImplementation(async (request: { action: string }) =>
    request.action === "describe" ? described() : new Promise((resolve) => (answer = resolve)),
  );
  const { refresh } = show(true);
  await screen.findByTestId("records");
  // A change goes out, then a Refresh reads the list again before the change answers.
  const late = page.props!.invoke(change, new AbortController().signal);
  const shown = page.props!.recordsVersion!;
  refresh(1);
  await waitFor(() => expect(page.props!.recordsVersion).toBe(shown + 1));
  await act(async () => {
    answer(offline);
    await late;
  });
  expect(page.props!.copy).toBeUndefined();
  expect(page.props!.dataset.operations.map((op) => op.operationId)).toEqual([id(4), id(5)]);
  // A change that answers from this computer's saved copy leaves the list read-only.
  backend.dataset.mockResolvedValue(offline);
  await act(() => page.props!.invoke(change, new AbortController().signal));
  expect(page.props!.copy).toEqual(copy);
  expect(page.props!.dataset.operations.map((op) => op.operationId)).toEqual([id(4)]);
});

it("stays as it is while the session is out, and sends its changes for the account it opened for", async () => {
  let answers = 0;
  const hear = (expired: boolean) =>
    act(async () =>
      hearListAccount(
        { account: "A", expired, relay: "relay.test", changes: 1, answer: ++answers },
        true,
      ),
    );
  const signedOut = { offline: true, signedOut: true, savedAtMs: 5 };
  await hear(false);
  backend.dataset.mockResolvedValue(described());
  const { refresh } = show(true);
  await screen.findByTestId("records");
  const operations = () => page.props!.dataset.operations.map((op) => op.operationId);

  // A read was out as the session ended, and answers with the signed-out copy.
  let answer!: (value: unknown) => void;
  backend.dataset.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  refresh(1);
  await waitFor(() => expect(answer).toBeDefined());
  await hear(true);
  await act(async () => answer(described({ copy: signedOut })));
  expect(page.props!.copy).toBeUndefined();
  expect(operations()).toEqual([id(4), id(5)]);
  const calls = backend.dataset.mock.calls.length;
  refresh(2);
  await act(async () => {});
  expect(backend.dataset.mock.calls.length, "nothing is read again meanwhile").toBe(calls);

  // Main turns a late change away. It is the page's to keep, and the list stays.
  backend.dataset.mockResolvedValue({
    kind: "refused",
    code: "other_account",
    message: "Sign in again to save this.",
    nothingSent: true,
  });
  await expect(page.props!.invoke(change, new AbortController().signal)).rejects.toMatchObject({
    refusal: { code: "other_account" },
    nothingSent: true,
  });
  expect(backend.dataset).toHaveBeenLastCalledWith({ ...change, action: "invoke", account: "A" });
  expect(operations()).toEqual([id(4), id(5)]);

  // Signed in again, it reads once, in place.
  const shown = page.props!.recordsVersion!;
  backend.dataset.mockResolvedValue(described());
  await hear(false);
  await waitFor(() => expect(page.props!.recordsVersion).toBeGreaterThan(shown));
  expect(operations()).toEqual([id(4), id(5)]);
});

it("reads its records again while its canvas shows, and not behind another canvas", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  onTestFinished(() => void vi.useRealTimers());
  backend.dataset.mockResolvedValue(described());
  const { canvas } = show(true);
  await screen.findByTestId("records");
  const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  await pass(33_000);
  const read = page.props!.recordsChanged!;
  expect(read).toBeGreaterThan(0);
  canvas(false);
  await pass(90_000);
  expect(page.props!.recordsChanged).toBe(read);
  canvas(true);
  await pass(3_000);
  expect(page.props!.recordsChanged).toBe(read + 1);
});

it("waits longer after a board that took many requests, so the agent keeps most of the budget", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  onTestFinished(() => void vi.useRealTimers());
  backend.dataset.mockImplementation(async (request: { action: string }) =>
    request.action === "describe"
      ? described()
      : { kind: "invoked", result: [], revision: 1, replayed: false },
  );
  show(true);
  await screen.findByTestId("records");
  const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const column = { ...change, operationId: id(4), input: { limit: 50 } };
  for (let read = 0; read < 8; read++)
    await act(() => page.props!.invoke(column, new AbortController().signal));
  const before = page.props!.recordsChanged!;
  await pass(78_000);
  expect(page.props!.recordsChanged).toBe(before);
  await pass(6_000);
  expect(page.props!.recordsChanged).toBe(before + 1);
});
