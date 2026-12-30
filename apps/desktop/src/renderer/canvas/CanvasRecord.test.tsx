// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  key,
  listMain,
  listRules,
  listShell,
  openListWindow,
  resetListPages,
  sizeListPages,
  type,
} from "../../testing/listPage";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { AccountGate } from "../AccountGate";
import { canvasContext } from "./canvasContext.testSupport";
import { CanvasLive } from "./CanvasLive";
import { WidgetFrame } from "./WidgetSettings";

const list = {
  kind: "table",
  datasetId: "list",
  tableId: "people",
  path: "decisions/dataset.json",
} as const;
const ctx = canvasContext({ folder: "Checkout" });
const onTitle = vi.fn();
const decision = "Keep checkout on one screen";
function widget(recordId?: string | number) {
  return (
    <CanvasLive
      ctx={ctx}
      placement={{
        id: recordId === undefined ? "list" : "record",
        source: { ...list, recordId },
        bounds: { x: 0, y: 0, width: 360, height: 280 },
        z: 1,
      }}
      expanded={false}
      focused
      visible
      onTitle={recordId === undefined ? undefined : onTitle}
    />
  );
}

function designList(place: "here" | "server" = "here") {
  const rules = listRules();
  const table = rules.tables[0]!;
  table.name = "Design decisions";
  table.primaryKeyFieldId = "Code";
  table.fields = table.fields.filter((field) =>
    ["Name", "Status", "Code", "Hidden"].includes(field.name),
  );
  for (const op of rules.operations)
    op.fieldIds = op.readOnly ? ["Code", "Name", "Status"] : ["Name"];
  const main = listMain(place, rules);
  main.rows.splice(0, main.rows.length, {
    id: 0,
    version: 3,
    values: { Name: decision, Status: "Todo", Code: 0, Hidden: "Private notes" },
  });
  return main;
}

it("offers Undo only on the card whose record changed", async () => {
  const main = designList();
  const dataset = vi.mocked(window.dohcDesktop!.dataset);
  const send = dataset.getMockImplementation()!;
  dataset.mockImplementation(async (request) => {
    const result = await send(request);
    if (
      request.action === "invoke" &&
      request.operationId === "read" &&
      result.kind === "invoked"
    ) {
      const input = request.input as { filters: { value: number }[] };
      if (input.filters[0]!.value === 1)
        return {
          ...result,
          result: {
            rows: [{ id: 1, version: 1, values: { Name: "Use a compact cart" } }],
            nextCursor: null,
          },
        };
    }
    return result;
  });
  const framed = (id: number) => (
    <div className="cv-card" data-testid={`card-${id}`}>
      <WidgetFrame actions={[]} title={<div className="cv-grip" />}>
        {widget(id)}
      </WidgetFrame>
    </div>
  );
  openListWindow(
    listShell(),
    <>
      {framed(0)}
      {framed(1)}
    </>,
  );
  await screen.findByText("Use a compact cart");
  fireEvent.click(await screen.findByText(decision));
  type(screen.getByRole("textbox"), "Move the total");
  key(screen.getByRole("textbox"), "Enter");
  const button = { name: "Undo last edit" };
  const undo = await within(screen.getByTestId("card-0")).findByRole("button", button);
  expect(within(screen.getByTestId("card-1")).queryByRole("button", button)).toBeNull();
  fireEvent.click(undo);
  await screen.findByText(decision);
  expect(main.asked[1]).toMatchObject({
    undoOf: main.asked[0]!.idempotencyKey,
    input: { id: 0, expectedVersion: 4, values: { Name: decision } },
  });
});

afterEach(async () => {
  cleanup();
  await resetListPages();
  vi.clearAllMocks();
});

it("edits only the pinned decision through its approved operation, beside the live source list", async () => {
  sizeListPages();
  const main = designList();
  const calls = vi.fn();
  main.gate = (ask) => {
    calls(ask);
    return undefined;
  };
  openListWindow(
    listShell(),
    <>
      {widget(0)}
      <div data-testid="source">{widget()}</div>
    </>,
  );
  const pin = within(await screen.findByTestId("canvas-record"));
  const source = within(screen.getByTestId("source"));
  await pin.findByText(decision);
  await source.findByText(decision);
  expect(calls).toHaveBeenCalledWith(
    expect.objectContaining({
      action: "invoke",
      operationId: "read",
      datasetPath: list.path,
      expectedDatasetId: "list",
      input: { limit: 1, filters: [{ fieldId: "Code", value: 0 }] },
    }),
  );
  expect(pin.queryByRole("grid")).toBeNull();
  expect(pin.queryByText("Private notes")).toBeNull();
  expect(within(pin.getByRole("group", { name: "Status" })).queryByRole("button")).toBeNull();
  fireEvent.click(pin.getByRole("button", { name: "Open source list" }));
  expect(ctx.open).toHaveBeenCalledWith(list);
  fireEvent.click(pin.getByText(decision));
  const revised = "Keep the order total visible";
  type(pin.getByRole("textbox"), revised);
  key(pin.getByRole("textbox"), "Enter");
  await source.findByText(revised);
  expect(main.asked).toMatchObject([
    {
      operationId: "edit",
      expectedDatasetId: "list",
      datasetPath: list.path,
      revision: 1,
      revisionSha256: main.rules.revisionSha256,
      onlyHere: true,
      input: { id: 0, expectedVersion: 3, values: { Name: revised } },
    },
  ]);
  await waitFor(() => expect(onTitle).toHaveBeenLastCalledWith(revised));
  const phone = "Show shipping before payment";
  main.rows[0]!.values.Name = phone;
  main.rows[0]!.version++;
  await main.say("onCollectionRecordsChanged");
  await pin.findByText(phone);
  await source.findByText(phone);
});

it("holds the desktop draft beside a phone edit and keeps it through closing and reopening", async () => {
  const main = designList();
  const shell = listShell();
  const mounted = openListWindow(shell, widget(0));
  fireEvent.click(await screen.findByText(decision));
  const draft = "Keep totals in a sticky footer";
  type(screen.getByRole("textbox"), draft);
  main.rows[0]!.values.Name = "Use the compact footer";
  main.rows[0]!.version++;
  await main.say("onCollectionRecordsChanged");
  await screen.findByText("Use the compact footer");
  key(screen.getByRole("textbox"), "Enter");
  await screen.findByText(/This record changed first/);
  expect(main.asked).toEqual([]);
  mounted.unmount();
  openListWindow(shell, widget(0));
  await screen.findByText(draft);
  expect(screen.getByText("Use the compact footer")).toBeTruthy();
  expect(main.asked).toEqual([]);
});

it("shows a held edit while the signed-in record cannot reload", async () => {
  const main = designList("server");
  main.set("A");
  openListWindow(listShell(), <AccountGate pending={null}>{widget(0)}</AccountGate>);
  fireEvent.click(await screen.findByText(decision));
  const draft = "Keep totals separate";
  type(screen.getByRole("textbox"), draft);
  main.rows[0]!.values.Name = "New label";
  main.rows[0]!.version++;
  await main.say("onCollectionRecordsChanged");
  await screen.findByText("New label");
  key(screen.getByRole("textbox"), "Enter");
  await screen.findByText(/This record changed first/);
  await main.become("A", { expired: true });
  main.gate = (ask) =>
    ask.operationId === "read" ? Promise.reject(new Error("Offline")) : undefined;
  await main.become("A");
  await main.say("onCollectionRulesChanged");
  await screen.findByRole("button", { name: "Try again" });
  expect(screen.getByDisplayValue(draft)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Copy value" })).toBeTruthy();
  expect(main.asked).toEqual([]);
});

it("keeps an interrupted edit without silently sending it on reopen", async () => {
  const main = designList();
  const shell = listShell();
  const mounted = openListWindow(shell, widget(0));
  fireEvent.click(await screen.findByText(decision));
  type(screen.getByRole("textbox"), "Leave the total visible while scrolling");
  mounted.unmount();
  openListWindow(shell, widget(0));
  await screen.findByText("Leave the total visible while scrolling");
  expect(main.asked).toEqual([]);
  expect(main.rows[0]!.values.Name).toBe(decision);
});

it("retires deleted values, recovers a restored record and keeps typed identifiers distinct", async () => {
  const main = designList();
  const view = openListWindow(listShell(), widget(0));
  await screen.findByText(decision);
  main.rows.length = 0;
  await main.say("onCollectionRecordsChanged");
  await screen.findByText("This record is no longer in the list.");
  expect(screen.queryByText(decision)).toBeNull();
  main.rows.push({ id: 0, version: 5, values: { Name: decision } });
  await main.say("onCollectionRecordsChanged");
  await screen.findByText(decision);
  const replace = (id: string | number) =>
    view.rerender(
      <WorkspaceSessionProvider workspaceId="home">{widget(id)}</WorkspaceSessionProvider>,
    );
  main.rows[0] = { id: 1, version: 1, values: { Name: "Numeric key" } };
  replace(1);
  await screen.findByText("Numeric key");
  replace("1");
  await screen.findByRole("button", { name: "Try again" });
  expect(screen.queryByText("Numeric key")).toBeNull();
  expect(main.asked).toEqual([]);
});

it("never falls back to an unfiltered read or a destructive list action", async () => {
  const main = designList();
  main.rules.operations[0]!.fieldIds = ["Name"];
  const calls = vi.fn();
  main.gate = (ask) => {
    calls(ask);
    return undefined;
  };
  openListWindow(listShell(), widget(0));
  await screen.findByText(/This record is unavailable/);
  main.rules.archived = true;
  await main.say("onCollectionRulesChanged");
  await screen.findByText(/The source list is archived/);
  expect(screen.queryByText(/Delete permanently/)).toBeNull();
  expect(calls).not.toHaveBeenCalledWith(expect.objectContaining({ action: "invoke" }));
});
