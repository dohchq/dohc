// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import * as fileHost from "../fileViewHost";
import {
  consumeTransactionalRecordFocus,
  clearTransactionalRecordFocus,
} from "../collections/transactionalRecordFocus";
import { afterEach, beforeAll, expect, it, vi, onTestFinished } from "vitest";
import type { AppViewEvent } from "../../ipc/bridgeContract";
import { collectionsRefusalError } from "../../ipc/errorWords";
import { deferred } from "../../testing/deferred";
import { registerPendingEditorDraft } from "../pendingEditorDrafts";
import { WorkspaceSessionProvider } from "../workspace/workspaceSession";
import { ShellErrorReporter, ShellNoticeClear } from "../shell/useShellError";
import { CanvasAdd } from "./CanvasAdd";
import { CanvasLive, openStandaloneApp } from "./CanvasLive";
import { WidgetFrame } from "./WidgetSettings";
import type { CanvasContext, Placement } from "./types";
import { recordShakes } from "@dohc/collection-views/testing/record-shakes";

// A probe that stands in for the table only in the render-count test.
const probe = vi.hoisted(() => ({
  on: false,
  views: [] as unknown[],
  onOpenScheduleSettings: undefined as (() => void) | undefined,
}));
vi.mock("../shell/lazyViews", async (actual) => {
  const real = await actual<typeof import("../shell/lazyViews")>();
  const Table = real.LazyTransactionalCollection;
  return {
    ...real,
    LazyTransactionalCollection: (props: ComponentProps<typeof Table>) => {
      if (!probe.on) return <Table {...props} />;
      probe.views.push(props.placementView);
      probe.onOpenScheduleSettings = props.onOpenScheduleSettings;
      return null;
    },
  };
});

// The table loads lazily. Its first import transforms the collection module
// graph, which took 15 to 25 s on a busy Windows machine. Loading it once here
// keeps that cold transform out of the table test's own limit.
beforeAll(async () => {
  await import("../ConnectedTransactionalCollection");
}, 120_000);

afterEach(() => {
  probe.on = false;
  probe.views = [];
  probe.onOpenScheduleSettings = undefined;
  cleanup();
  vi.unstubAllGlobals();
});

function appPlacement(
  path: string,
  { id = "slot", versionId }: { id?: string; versionId?: string } = {},
): Placement {
  return {
    id,
    source: { kind: "app", path, ...(versionId && { versionId }) },
    bounds: { x: 0, y: 0, width: 500, height: 400 },
    z: 1,
  };
}

function openedOrders(viewId: string | undefined) {
  return {
    kind: "opened",
    viewId,
    publicationId: "orders",
    partition: "owner-orders",
    url: "http://127.0.0.1:43101/",
  };
}

it("makes opening a standalone page explicit in Library and keeps manifest apps on Add", async () => {
  const open = vi.fn();
  const ctx = {
    workspaceId: "home",
    files: [],
    open,
    report: vi.fn(),
    directOpen: true,
  } as unknown as CanvasContext;
  vi.stubGlobal("dohcDesktop", {
    listSites: async () => ({
      sites: ["garden", "orders"].map((root) => ({
        root,
        title: root,
        authority: { kind: "workspace" },
        sourceFiles: [
          root + "/index.html",
          ...(root === "orders" ? [root + "/app.publish.json"] : []),
        ],
      })),
    }),
    dataset: async () => ({ kind: "list", datasets: [] }),
  });
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasAdd ctx={ctx} close={vi.fn()} initialSection="Apps" />
    </WorkspaceSessionProvider>,
  );
  const garden = await screen.findByRole("button", { name: /^Open garden, app, garden/ });
  expect(garden.textContent).toContain("Can use the internet");
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(garden);
  expect(open).toHaveBeenCalledWith({ kind: "app", path: "garden" }, undefined, "openApp");
  fireEvent.click(screen.getByRole("button", { name: "Add orders, app, orders" }));
  expect(open).toHaveBeenLastCalledWith({ kind: "app", path: "orders" });
});

it("stops an Open request on earlier decisions, list access, repairs or a retired placement", async () => {
  const publishOwnerApp = vi.fn();
  vi.stubGlobal("dohcDesktop", { publishOwnerApp });
  const first = { kind: "localChecked", approval: null, ended: [] };
  const candidateDigest = "b".repeat(64);
  for (const status of [{ staged: {} }, { approval: {} }, { ended: [{}] }]) {
    publishOwnerApp.mockResolvedValueOnce({ ...first, ...status });
    await openStandaloneApp("home", "garden", () => true);
    expect(publishOwnerApp).toHaveBeenCalledOnce();
    publishOwnerApp.mockClear();
  }
  for (const result of [
    { kind: "openingAccess", capabilities: [{}] },
    { kind: "missingDoctype" },
  ]) {
    publishOwnerApp.mockResolvedValueOnce(first).mockResolvedValueOnce(result);
    await openStandaloneApp("home", "garden", () => true);
    expect(publishOwnerApp).toHaveBeenCalledTimes(2);
    publishOwnerApp.mockClear();
  }
  const prepared = deferred<{ kind: "prepared"; local: true; approvalId: string }>();
  publishOwnerApp
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce({ kind: "openingAccess", capabilities: [], candidateDigest })
    .mockReturnValueOnce(prepared.promise);
  let active = true;
  const pending = openStandaloneApp("home", "garden", () => active);
  await vi.waitFor(() =>
    expect(publishOwnerApp).toHaveBeenCalledWith({
      action: "prepareLocal",
      workspaceId: "home",
      appRoot: "garden",
      versionId: "main",
      opening: { direct: candidateDigest },
    }),
  );
  active = false;
  prepared.resolve({ kind: "prepared", local: true, approvalId: "unused" });
  await pending;
  expect(publishOwnerApp).toHaveBeenLastCalledWith({
    action: "cancel",
    workspaceId: "home",
    approvalId: "unused",
  });
  expect(publishOwnerApp).not.toHaveBeenCalledWith(expect.objectContaining({ action: "approve" }));
});

it("opens another version's app as that version's preview, never through Main's approval", async () => {
  const ctx = { workspaceId: "home", files: [], report: vi.fn() } as unknown as CanvasContext;
  const appView = vi.fn(async ({ viewId }: { viewId: string }) => ({ kind: "unapproved", viewId }));
  const publishOwnerApp = vi.fn(() => new Promise(() => undefined));
  vi.stubGlobal("dohcDesktop", {
    appView,
    publishOwnerApp,
    onAppViewEvent: () => () => {},
    getSitePackage: async () => ({ root: "garden", title: "Garden" }),
    onLocalAppsChanged: () => () => {},
  });
  const show = (placement: Placement) => (
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasLive expanded={false} ctx={ctx} placement={placement} focused visible />
    </WorkspaceSessionProvider>
  );
  const opened = (versionId: string) =>
    expect(appView).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: "open", versionId }),
    );
  const { rerender } = render(show(appPlacement("garden", { versionId: "draft" })));
  await screen.findByRole("button", { name: "App access" });
  opened("draft");
  expect(publishOwnerApp).not.toHaveBeenCalled();
  rerender(show(appPlacement("garden")));
  await vi.waitFor(() => opened("main"));
  await vi.waitFor(() =>
    expect(publishOwnerApp).toHaveBeenCalledWith(expect.objectContaining({ versionId: "main" })),
  );
});

it("closes an open app review when the version changes, so nobody approves the one before", async () => {
  const ctx = { workspaceId: "home", files: [], report: vi.fn() } as unknown as CanvasContext;
  const asked: { action: string; versionId?: string; approvalId?: string }[] = [];
  vi.stubGlobal("dohcDesktop", {
    appView: async ({ viewId }: { viewId: string }) => ({ kind: "unapproved", viewId }),
    publishOwnerApp: async (input: (typeof asked)[number]) => {
      asked.push(input);
      if (input.action === "checkLocal")
        return { kind: "localChecked", review: "first", approval: null, staged: null, ended: [] };
      return new Promise(() => undefined);
    },
    onAppViewEvent: () => () => {},
    getSitePackage: async () => ({ root: "garden", title: "Garden" }),
    onLocalAppsChanged: () => () => {},
  });
  const show = (versionId: string) => (
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasLive
        expanded={false}
        ctx={ctx}
        placement={appPlacement("garden", { versionId })}
        focused
        visible
      />
    </WorkspaceSessionProvider>
  );
  const prepared = (versionId: string) =>
    asked.some((input) => input.action === "prepareLocal" && input.versionId === versionId);
  const { rerender } = render(show("draft"));
  fireEvent.click(await screen.findByRole("button", { name: "App access" }));
  await vi.waitFor(() => expect(prepared("draft")).toBe(true));
  rerender(show("later"));
  await vi.waitFor(() => expect(screen.queryByTestId("app-publication-dialog")).toBeNull());
  fireEvent.click(await screen.findByRole("button", { name: "App access" }));
  await vi.waitFor(() => expect(prepared("later")).toBe(true));
});

it("drops an Open that is still being prepared when the version changes", async () => {
  const ctx = { workspaceId: "home", files: [], report: vi.fn() } as unknown as CanvasContext;
  const preparing = deferred<{ kind: "prepared"; local: true; approvalId: string }>();
  const publishOwnerApp = vi.fn(async (input: { action: string; opening?: unknown }) => {
    if (input.action === "checkLocal") return { kind: "localChecked", approval: null, ended: [] };
    if (input.opening === "inspect")
      return { kind: "openingAccess", capabilities: [], candidateDigest: "b".repeat(64) };
    if (input.action === "prepareLocal") return preparing.promise;
    return {};
  });
  vi.stubGlobal("dohcDesktop", {
    appView: async ({ viewId }: { viewId: string }) => ({ kind: "unapproved", viewId }),
    publishOwnerApp,
    onAppViewEvent: () => () => {},
    getSitePackage: async () => ({ root: "garden", title: "Garden" }),
    onLocalAppsChanged: () => () => {},
  });
  const show = (versionId?: string) => (
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasLive
        expanded={false}
        ctx={ctx}
        placement={appPlacement("garden", { versionId })}
        focused
        visible
      />
    </WorkspaceSessionProvider>
  );
  const { rerender } = render(show());
  fireEvent.click(await screen.findByRole("button", { name: "Open app" }));
  rerender(show("draft"));
  await screen.findByRole("button", { name: "App access" });
  preparing.resolve({ kind: "prepared", local: true, approvalId: "one" });
  await vi.waitFor(() =>
    expect(publishOwnerApp).toHaveBeenLastCalledWith({
      action: "cancel",
      workspaceId: "home",
      approvalId: "one",
    }),
  );
  expect(publishOwnerApp).not.toHaveBeenCalledWith(expect.objectContaining({ action: "approve" }));
});

it("keeps list storage recovery on the placed app that needs it, out of Apps discovery", async () => {
  const ctx = { workspaceId: "home", files: [], report: vi.fn() } as unknown as CanvasContext;
  const refusal = { kind: "unclaimed", words: "Choose a computer." } as const;
  let kept = false;
  vi.stubGlobal("dohcDesktop", {
    listSites: async () => ({ sites: [] }),
    dataset: async () => ({ kind: "collections-refused", refusal }),
    appView: async ({ viewId }: { viewId: string }) => {
      if (!kept) throw collectionsRefusalError(refusal);
      return { kind: "unapproved", viewId };
    },
    keepCollectionsHere: async () => {
      kept = true;
      return { kept };
    },
    onAppViewEvent: () => () => {},
    getSitePackage: async () => ({ root: "orders", title: "Order form" }),
    onLocalAppsChanged: () => () => {},
  });
  const { rerender } = render(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasAdd ctx={ctx} close={vi.fn()} initialSection="Apps" />
    </WorkspaceSessionProvider>,
  );
  await screen.findByText(/No apps|No matches|No results/i);
  expect(screen.queryByRole("button", { name: "Use this computer" })).toBeNull();
  const placement = appPlacement("orders");
  rerender(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasLive expanded={false} ctx={ctx} placement={placement} focused visible />
    </WorkspaceSessionProvider>,
  );
  const keep = await screen.findByRole("button", { name: "Use this computer" });
  expect(kept).toBe(false);
  fireEvent.click(keep);
  await screen.findByRole("button", { name: "App access" });
  expect(kept).toBe(true);
  expect(screen.queryByTestId("app-view-webview")).toBeNull();
});

it("does not offer to take over a joined workspace's tables", async () => {
  const ctx = { workspaceId: "home", report: vi.fn() } as unknown as CanvasContext;
  vi.stubGlobal("dohcDesktop", {
    appView: async () => {
      throw collectionsRefusalError({
        kind: "joined",
        words: "Open the workspace on the other computer.",
      });
    },
    onAppViewEvent: () => () => {},
    getSitePackage: async () => ({ root: "orders", title: "Order form" }),
    onLocalAppsChanged: () => () => {},
  });
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasLive expanded={false} ctx={ctx} placement={appPlacement("orders")} focused visible />
    </WorkspaceSessionProvider>,
  );
  await screen.findByText("Open the workspace on the other computer.");
  expect(screen.queryByRole("button", { name: "Use this computer" })).toBeNull();
});

it("names a placed app by its title, and by its folder only when it has none", async () => {
  const ctx = {
    workspaceId: "home",
    report: vi.fn(),
    refresh: vi.fn(),
  } as unknown as CanvasContext;
  const names = async (site: { root: string; title: string } | null) => {
    const onTitle = vi.fn();
    vi.stubGlobal("dohcDesktop", {
      appView: () => new Promise(() => {}),
      onAppViewEvent: () => () => {},
      getSitePackage: async () => site,
      onLocalAppsChanged: () => () => {},
    });
    render(
      <WorkspaceSessionProvider workspaceId="home">
        <CanvasLive
          expanded={false}
          ctx={ctx}
          placement={appPlacement("orders")}
          focused
          visible
          onTitle={onTitle}
        />
      </WorkspaceSessionProvider>,
    );
    await vi.waitFor(() => expect(onTitle).toHaveBeenCalled());
    cleanup();
    return onTitle.mock.calls.map(([title]) => title);
  };
  expect(await names({ root: "orders", title: "Order form" })).toEqual(["Order form"]);
  expect(await names(null)).toEqual(["orders"]);
});

it("retires stale match counts and the picker when the app leaves a private Main canvas", async () => {
  const checking = deferred<string[]>();
  const find = vi
    .spyOn(await import("./UseWithList"), "findMatches")
    .mockResolvedValueOnce(["Stall"])
    .mockRejectedValueOnce(new Error("The original list changed."))
    .mockImplementation(() => checking.promise);
  onTestFinished(() => {
    find.mockRestore();
  });
  let rules!: (event: { workspaceId: string }) => void;
  const placement = appPlacement("orders");
  const ctx = { workspaceId: "home", report: vi.fn(), open: vi.fn() } as unknown as CanvasContext;
  const dataset = vi.fn(() => new Promise(() => {}));
  vi.stubGlobal("dohcDesktop", {
    appView: async (input: { action: string; viewId?: string }) =>
      input.action === "open"
        ? { ...openedOrders(input.viewId), liveReload: false, visitors: false }
        : { kind: "closed", viewId: input.viewId },
    onAppViewEvent: () => () => {},
    onLocalAppsChanged: () => () => {},
    onWorkspaceActivity: () => () => {},
    onCollectionRulesChanged: (listen: typeof rules) => {
      rules = listen;
      return () => {};
    },
    getSitePackage: async () => ({
      root: "orders",
      title: "Orders",
      authority: { kind: "workspace" },
      declaredCollections: { datasetPaths: ["orders/dataset.json"], collectionPaths: [] },
    }),
    publishOwnerApp: async () => ({ kind: "localChecked", review: "approved", approval: null }),
    dataset,
  });
  const show = (directOpen: boolean) => (
    <WorkspaceSessionProvider workspaceId="home">
      <div className="cv-card">
        <WidgetFrame title={<div className="cv-grip">Orders</div>} actions={[]}>
          <CanvasLive
            expanded={false}
            ctx={{ ...ctx, directOpen }}
            placement={placement}
            focused
            visible
          />
        </WidgetFrame>
      </div>
    </WorkspaceSessionProvider>
  );
  const view = render(show(true));
  const hint = { name: "1 matching list" };
  await screen.findByRole("button", hint);
  act(() => rules({ workspaceId: "home" }));
  await vi.waitFor(() => expect(find).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(screen.queryByRole("button", hint)).toBeNull());
  act(() => rules({ workspaceId: "home" }));
  await vi.waitFor(() => expect(find).toHaveBeenCalledTimes(3));
  expect(screen.queryByRole("button", hint)).toBeNull();
  await act(async () => checking.resolve(["Stall", "Market"]));
  await screen.findByRole("button", { name: "2 matching lists" });
  fireEvent.click(await screen.findByRole("button", { name: "Widget settings" }));
  fireEvent.click(await screen.findByText("Use with another list…"));
  await screen.findByText("Checking lists…");
  expect(dataset).toHaveBeenCalled();
  view.rerender(show(false));
  expect(screen.queryByRole("dialog", { name: "Use with another list" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Widget settings" })).toBeNull();
  expect(ctx.open).not.toHaveBeenCalled();
});

it("retries access and build failures without approving anything", async () => {
  const message = "Add <!doctype html> at the start of demo/index.html.";
  const publishOwnerApp = vi
    .fn()
    .mockRejectedValueOnce(new Error("Could not read approvals"))
    .mockResolvedValueOnce({ kind: "localChecked", ended: [] })
    .mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'desktop:publish-owner-app': AppInspectionError: " + message,
      ),
    )
    .mockResolvedValueOnce({ kind: "localChecked", ended: [] })
    .mockResolvedValueOnce({
      kind: "openingAccess",
      capabilities: [],
      candidateDigest: "a".repeat(64),
    });
  vi.stubGlobal("dohcDesktop", {
    appView: async ({ viewId }: { viewId: string }) => ({ kind: "unapproved", viewId }),
    getSitePackage: async () => ({ root: "demo", title: "Demo" }),
    onLocalAppsChanged: () => () => {},
    onAppViewEvent: () => () => {},
    publishOwnerApp,
  });
  const ctx = { workspaceId: "home", report: vi.fn() } as unknown as CanvasContext;
  const placement = appPlacement("demo");
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasLive expanded={false} ctx={ctx} placement={placement} focused visible />
    </WorkspaceSessionProvider>,
  );
  await screen.findByText("Couldn’t check this app’s access.");
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByText(message);
  expect(screen.queryByText("Choose what this app can use before it opens.")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByRole("button", { name: "Open app" });
  expect(screen.queryByText(message)).toBeNull();
  expect(publishOwnerApp.mock.calls.map(([input]) => input.action)).toEqual([
    "checkLocal",
    "checkLocal",
    "prepareLocal",
    "checkLocal",
    "prepareLocal",
  ]);
});

it("lists everything an app can do before one Allow, and sends what it can't list to App access", async () => {
  const candidateDigest = "c".repeat(64);
  const operation = (name: string, readOnly: boolean, display: object) => ({
    operationId: name,
    name,
    access: "owner",
    readOnly,
    display,
  });
  const list = (datasetId: string, name: string, alias: string, operations: object[]) => ({
    kind: "dataset",
    datasetId,
    name,
    alias,
    operations,
  });
  const lists = [
    list("one", "Stock", "stock", [
      operation("list", true, {
        kind: "read",
        label: "List",
        fields: ["Item", "Price"],
        table: "Lanterns",
      }),
      operation("edit", false, { kind: "edit", label: "Edit", fields: ["Price"] }),
      operation("remove", false, { kind: "delete", label: "Delete", fields: [] }),
      operation("sell", false, { kind: "action", label: "Sell one", fields: [] }),
      operation("count", true, { kind: "action", label: "Count", fields: [] }),
    ]),
    list("two", "Orders", "orders", [
      operation("add", false, { kind: "create", label: "Add", fields: ["Name"] }),
    ]),
    // Another list with the same name stays its own line.
    list("three", "Orders", "old", [
      operation("add", false, { kind: "create", label: "Add", fields: ["Name"] }),
    ]),
  ];
  let capabilities: object[] = lists;
  const publishOwnerApp = vi.fn(
    async ({ action, opening }: { action: string; opening?: unknown }) =>
      action === "checkLocal"
        ? { kind: "localChecked", ended: [] }
        : action === "prepareLocal"
          ? opening === "inspect"
            ? { kind: "openingAccess", capabilities, candidateDigest }
            : { kind: "prepared", local: true, approvalId: "approval" }
          : { kind: "published", local: true },
  );
  vi.stubGlobal("dohcDesktop", {
    appView: async ({ viewId }: { viewId: string }) => ({ kind: "unapproved", viewId }),
    getSitePackage: async () => ({ root: "shop", title: "Fair shop" }),
    onLocalAppsChanged: () => () => {},
    onAppViewEvent: () => () => {},
    publishOwnerApp,
  });
  const ctx = { workspaceId: "home", report: vi.fn() } as unknown as CanvasContext;
  const placement = appPlacement("shop");
  const widget = (
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasLive expanded={false} ctx={ctx} placement={placement} focused visible />
    </WorkspaceSessionProvider>
  );
  render(widget);
  const allow = await screen.findByRole("button", { name: "Allow and open" });
  await screen.findByRole("heading", { name: "Fair shop" });
  expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
    "Edit records in StockPrice",
    "Delete records from Stock",
    'Run "Sell one" in StockChanges data',
    "Add records to Orders (orders)Name",
    "Add records to Orders (old)Name",
    "Read records from Stock · LanternsItem, Price",
    'Run "Count" in StockReads only',
    "It can send what it receives to other websites.",
  ]);
  expect(screen.getAllByRole("button")).toEqual([allow]);
  expect(publishOwnerApp).not.toHaveBeenCalledWith(expect.objectContaining({ action: "approve" }));
  fireEvent.click(allow);
  await vi.waitFor(() =>
    expect(publishOwnerApp).toHaveBeenCalledWith({
      action: "approve",
      workspaceId: "home",
      approvalId: "approval",
      candidateDigest,
    }),
  );
  cleanup();

  capabilities = [...lists, { kind: "collection-create" }];
  render(widget);
  await screen.findByText("Choose what this app can use before it opens.");
  expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["App access"]);
});

it("adds a doctype to the inspected file, checks again and undoes only that edit", async () => {
  const original = "\ufeff<title>Garden</title>\r\n<p>June</p>";
  const hash = "a".repeat(64),
    next = "b".repeat(64);
  let source = "original";
  const publishOwnerApp = vi.fn(async ({ action }: { action: string }) => {
    if (action === "checkLocal") return { kind: "localChecked", ended: [] };
    return source === "repaired"
      ? { kind: "openingAccess", capabilities: [], candidateDigest: hash }
      : { kind: "missingDoctype", contentHash: source === "original" ? hash : next };
  });
  const writing = deferred<{ status: "written"; contentHash: string }>();
  const writeWorkspaceText = vi
    .fn()
    .mockReturnValueOnce(writing.promise)
    .mockResolvedValueOnce({ status: "conflict" });
  const readWorkspaceText = vi
    .fn()
    .mockResolvedValueOnce({ text: original, contentHash: hash, truncated: false })
    .mockResolvedValueOnce({ text: "Changed", contentHash: hash, truncated: false });
  vi.stubGlobal("dohcDesktop", {
    appView: async ({ viewId }: { viewId: string }) => ({ kind: "unapproved", viewId }),
    getSitePackage: async () => ({ root: "garden", title: "Garden" }),
    onLocalAppsChanged: () => () => {},
    onAppViewEvent: () => () => {},
    publishOwnerApp,
    writeWorkspaceText,
    readWorkspaceText,
  });
  const notice = vi.fn(),
    report = vi.fn();
  const appEdits = {
    live: { current: true },
    pending: new Set<string>(),
    listeners: new Set<(root: string) => void>(),
  };
  const ctx = { workspaceId: "home", notice, report, appEdits } as unknown as CanvasContext;
  const placement = appPlacement("garden");
  const canvas = (visible: boolean) => (
    <WorkspaceSessionProvider workspaceId="home">
      <article className="cv-card">
        <div className="cv-head" />
        <CanvasLive expanded={false} ctx={ctx} placement={placement} focused visible={visible} />
      </article>
    </WorkspaceSessionProvider>
  );
  const { rerender } = render(canvas(true));
  const shaken = recordShakes();
  const fix = await screen.findByRole("button", { name: "Add missing line" });
  const file = { workspaceId: "home", relativePath: "garden/index.html" };
  expect(readWorkspaceText).toHaveBeenCalledWith({ ...file, expectedVersionId: "main" });
  let dirty = true;
  const unregister = registerPendingEditorDraft(
    () => dirty,
    async () => {},
    () => {},
    () => ({ workspaceId: "home", path: file.relativePath }),
  );
  try {
    fireEvent.click(fix);
    await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
    expect(shaken).toEqual([document.querySelector(".cv-head")]);
    expect(writeWorkspaceText).not.toHaveBeenCalled();
  } finally {
    dirty = false;
    unregister();
  }
  fireEvent.click(fix);
  rerender(canvas(false));
  source = "repaired";
  await act(async () => writing.resolve({ status: "written", contentHash: next }));
  expect(notice).toHaveBeenCalledOnce();
  rerender(canvas(true));
  await screen.findByRole("button", { name: "Open app" });
  expect(writeWorkspaceText).toHaveBeenCalledWith({
    ...file,
    localMainOnly: true,
    expectedContentHash: hash,
    text: "\ufeff<!doctype html>\r\n" + original.slice(1),
  });
  expect(
    publishOwnerApp.mock.calls.every(([input]) =>
      ["checkLocal", "prepareLocal"].includes(input.action),
    ),
  ).toBe(true);
  source = "changed";
  await act(async () => {
    await notice.mock.calls[0]![1]();
  });
  expect(writeWorkspaceText).toHaveBeenLastCalledWith({
    ...file,
    localMainOnly: true,
    expectedContentHash: next,
    text: original,
  });
  await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(2));
  await screen.findByText("The page changed or couldn’t be read. Check it again.");
  expect(screen.queryByRole("button", { name: "Add missing line" })).toBeNull();
  appEdits.live.current = false;
  notice.mock.calls[0]![1]();
  expect(writeWorkspaceText).toHaveBeenCalledTimes(2);
});

it("keeps an unapproved app stopped, then runs its own view without editor actions", async () => {
  const openTable = vi.fn(() => true);
  const host = vi
    .spyOn(fileHost, "useFileViewHost")
    .mockReturnValue({ openTable } as unknown as fileHost.FileViewHost);
  onTestFinished(() => {
    host.mockRestore();
    clearTransactionalRecordFocus("home");
  });
  const open = vi.fn();
  const ctx = {
    workspaceId: "home",
    open,
    report: vi.fn(),
    refresh: vi.fn(),
  } as unknown as CanvasContext;
  const placement = appPlacement("orders");
  const listeners = new Set<(event: { workspaceId: string }) => void>();
  let approved = false;
  let edited = false;
  let activity!: () => void;
  const appView = vi.fn(async ({ viewId }: { viewId: string }) =>
    approved ? openedOrders(viewId) : { kind: "unapproved", viewId },
  );
  let emit!: (event: AppViewEvent) => void;
  vi.stubGlobal("dohcDesktop", {
    appView,
    onWorkspaceActivity: (listener: (event: { workspaceId: string }) => void) => {
      activity = () => listener({ workspaceId: "home" });
      return () => {};
    },
    onAppViewEvent: (listener: typeof emit) => {
      emit = listener;
      return () => {};
    },
    getSitePackage: async () => ({ root: "orders", title: "Order form" }),
    onLocalAppsChanged: (listener: (event: { workspaceId: string }) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    cloudStatus: async () => ({ workspaceSynced: false }),
    getUserSettings: async () => ({ settings: { apps: { sendToPhones: false } } }),
    listRelayShareLinks: async () => ({ links: [] }),
    publishOwnerApp: async ({ action }: { action: string }) =>
      action === "checkLocal"
        ? {
            kind: "localChecked",
            review: edited ? "changed" : "unapproved",
            approval: null,
            ended: [],
            source: { sourceRevision: "b".repeat(64), sourcePaths: ["orders/main.ts"] },
          }
        : { kind: "listed", publications: [], nextCursor: null },
  });
  const reportFailure = vi.fn();
  const clear = vi.fn();
  const show = (focused: boolean) => (
    <WorkspaceSessionProvider workspaceId="home">
      <ShellErrorReporter.Provider value={reportFailure}>
        <ShellNoticeClear.Provider value={clear}>
          <CanvasLive expanded={false} ctx={ctx} placement={placement} focused={focused} visible />
        </ShellNoticeClear.Provider>
      </ShellErrorReporter.Provider>
    </WorkspaceSessionProvider>
  );
  const { rerender, container, unmount } = render(show(false));
  fireEvent.click(await screen.findByRole("button", { name: "App access" }));
  const dialog = await screen.findByRole("dialog", { name: "Order form" });
  expect(container.contains(dialog)).toBe(false);
  expect(screen.queryByTestId("app-view-webview")).toBeNull();
  fireEvent.keyDown(document, { key: "Escape" });
  approved = true;
  act(() => {
    for (const notify of listeners) notify({ workspaceId: "home" });
  });
  const guest = await screen.findByTestId("app-view-webview");
  expect(appView).toHaveBeenLastCalledWith(
    expect.objectContaining({
      action: "open",
      canvasPlacementId: "slot",
      viewId: guest.dataset.cvView,
    }),
  );
  expect(guest.getAttribute("partition")).toBe("owner-orders");
  rerender(show(true));
  expect(screen.getByTestId("app-view-webview")).toBe(guest);
  edited = true;
  act(() => activity?.());
  const update = await screen.findByRole("button", { name: "Review update" }, { timeout: 4000 });
  expect(screen.getByTestId("app-view-webview")).toBe(guest);
  fireEvent.click(update);
  expect(await screen.findByRole("dialog", { name: "Order form" })).toBeTruthy();
  fireEvent.keyDown(document, { key: "Escape" });
  const viewId = guest.dataset.cvView!;
  emit({ viewId: "other", kind: "app-open-file", path: "other/info.md" });
  emit({ viewId, kind: "app-open-file", path: "orders/info.md" });
  emit({
    viewId,
    kind: "app-open-collection",
    datasetPath: "orders/dataset.json",
    datasetId: "stock",
    tableId: "item",
    history: false,
  });
  expect(open.mock.calls).toEqual([
    [{ kind: "file", path: "orders/info.md" }],
    [{ kind: "table", path: "orders/dataset.json", datasetId: "stock", tableId: "item" }],
  ]);
  const scope = {
    workspaceId: "home",
    datasetPath: "orders/dataset.json",
    datasetId: "stock",
    tableId: "item",
    groupId: "file-table",
  };
  const target = {
    viewId,
    kind: "app-open-collection" as const,
    datasetPath: scope.datasetPath,
    datasetId: scope.datasetId,
    tableId: scope.tableId,
  };
  emit({ ...target, history: false, recordKey: "5" });
  expect(openTable).toHaveBeenCalledWith(scope.datasetPath, scope.tableId);
  expect(consumeTransactionalRecordFocus(scope)).toMatchObject({
    lookup: { kind: "key", recordKey: "5" },
    edit: true,
    expectedDatasetId: "stock",
  });
  emit({ ...target, history: true });
  expect(consumeTransactionalRecordFocus(scope)).toMatchObject({
    lookup: { kind: "history" },
    expectedDatasetId: "stock",
  });
  expect(open).toHaveBeenCalledTimes(2);
  act(() => emit({ viewId, kind: "download-blocked", filename: "report.csv" }));
  expect(reportFailure).toHaveBeenCalledWith(
    expect.objectContaining({
      identity: `app-view-download:${viewId}`,
      title: "dohc did not download report.csv",
      action: expect.objectContaining({ label: "Open in browser", run: expect.any(Function) }),
    }),
  );
  act(() => emit({ viewId, kind: "app-crashed", message: "Order unavailable" }));
  expect(reportFailure).toHaveBeenCalledWith(
    expect.objectContaining({
      identity: `app-view:${viewId}`,
      details: [["App error", "Order unavailable"]],
      retry: expect.any(Function),
    }),
  );
  clear.mockClear();
  unmount();
  expect(clear).toHaveBeenCalledWith(`app-view:${viewId}`);
});

it("wires canvas app agent setup, chat open, and Room agent selection", async () => {
  const openSettings = vi.fn();
  const openChat = vi.fn();
  const channel = { id: "room-1", wireId: "wire-1" } as CanvasContext["channel"];
  const storageKey = `dohc:room:${JSON.stringify(["home", "wire-1"])}:agent`;
  localStorage.setItem(storageKey, JSON.stringify(["claude", "Claude", "claude-code"]));
  const ctx = {
    workspaceId: "home",
    channel,
    settings: {
      settings: {
        agents: {
          claude: {
            id: "claude",
            name: "Claude",
            enabled: true,
            launch: { tool: "claude-code" },
          },
        },
      },
    },
    open: vi.fn(),
    openSettings,
    openChat,
    report: vi.fn(),
    refresh: vi.fn(),
  } as unknown as CanvasContext;
  const placement = appPlacement("orders");
  let emit!: (event: AppViewEvent) => void;
  const appView = vi.fn(async (input: { action: string; viewId?: string }) =>
    input.action === "open"
      ? { ...openedOrders(input.viewId), liveReload: false, visitors: false }
      : { kind: "agent", viewId: input.viewId },
  );
  vi.stubGlobal("dohcDesktop", {
    appView,
    onWorkspaceActivity: () => () => {},
    onAppViewEvent: (listener: typeof emit) => {
      emit = listener;
      return () => {};
    },
    getSitePackage: async () => ({ root: "orders", title: "Order form" }),
    onLocalAppsChanged: () => () => {},
    publishOwnerApp: async () => ({
      kind: "localChecked",
      review: "approved",
      approval: null,
      ended: [],
    }),
  });
  try {
    render(
      <WorkspaceSessionProvider workspaceId="home">
        <CanvasLive expanded={false} ctx={ctx} placement={placement} focused visible />
      </WorkspaceSessionProvider>,
    );
    const guest = await screen.findByTestId("app-view-webview");
    const viewId = guest.dataset.cvView!;
    expect(appView).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "open",
        canvasPlacementId: "slot",
        agentId: "claude",
      }),
    );
    emit({ viewId, kind: "app-agent-setup", agentId: "claude" });
    emit({ viewId, kind: "app-agent-setup" });
    emit({ viewId, kind: "app-open-chat", channelId: "dm-claude" });
    expect(openSettings.mock.calls).toEqual([[{ agentId: "claude" }], ["add"]]);
    expect(openChat.mock.calls).toEqual([[{ channelId: "dm-claude" }]]);
  } finally {
    localStorage.removeItem(storageKey);
  }
});

it("matches full Room agent identity, keeps disabled selections, and drops replaced or shared Room agents", async () => {
  const channel = { id: "room-2", wireId: "wire-2" } as CanvasContext["channel"];
  const storageKey = `dohc:room:${JSON.stringify(["home", "wire-2"])}:agent`;
  const placement = appPlacement("orders", { id: "slot-2" });
  const appView = vi.fn(async (input: { action: string; viewId?: string }) =>
    input.action === "open"
      ? { ...openedOrders(input.viewId), liveReload: false, visitors: false }
      : { kind: "agent", viewId: input.viewId },
  );
  vi.stubGlobal("dohcDesktop", {
    appView,
    onWorkspaceActivity: () => () => {},
    onAppViewEvent: () => () => {},
    getSitePackage: async () => ({ root: "orders", title: "Order form" }),
    onLocalAppsChanged: () => () => {},
    publishOwnerApp: async () => ({
      kind: "localChecked",
      review: "approved",
      approval: null,
      ended: [],
    }),
  });
  const baseCtx = {
    workspaceId: "home",
    open: vi.fn(),
    openSettings: vi.fn(),
    openChat: vi.fn(),
    report: vi.fn(),
    refresh: vi.fn(),
  };
  function show(choice: { memory: string; enabled: boolean }, room = channel) {
    const nova = { id: "nova", name: "Nova", ...choice, launch: { tool: "claude-code" } };
    const ctx = {
      ...baseCtx,
      channel: room,
      settings: { settings: { agents: { nova } } },
    } as unknown as CanvasContext;
    return (
      <WorkspaceSessionProvider workspaceId="home">
        <CanvasLive expanded={false} ctx={ctx} placement={placement} focused visible />
      </WorkspaceSessionProvider>
    );
  }
  try {
    // A replacement with the same ID but a new memory does not inherit app asks.
    localStorage.setItem(storageKey, JSON.stringify(["nova", "mem-old"]));
    const { rerender } = render(show({ memory: "mem-new", enabled: true }));
    await screen.findByTestId("app-view-webview");
    const openCall = appView.mock.calls.find(([input]) => input.action === "open")?.[0] as Record<
      string,
      unknown
    >;
    expect(openCall.agentId).toBeUndefined();

    // A matching disabled agent syncs without reopening, so askAgent can offer setup.
    rerender(show({ memory: "mem-old", enabled: false }));
    expect(appView).toHaveBeenCalledWith(
      expect.objectContaining({ action: "agent", agentId: "nova" }),
    );
    expect(appView.mock.calls.filter(([input]) => input.action === "open")).toHaveLength(1);

    // A shared Room clears the selection without reopening.
    rerender(
      show(
        { memory: "mem-old", enabled: true },
        { ...channel, fileLinks: { kind: "shared", shares: [[]] } },
      ),
    );
    expect(appView).toHaveBeenCalledWith(
      expect.objectContaining({ action: "agent", agentId: null }),
    );
  } finally {
    localStorage.removeItem(storageKey);
  }
});

it("keeps a saved table bound to its original dataset on open, local storage consent and retry", async () => {
  const ctx = { workspaceId: "home", report: vi.fn() } as unknown as CanvasContext;
  const placement: Placement = {
    id: "slot",
    bounds: { x: 0, y: 0, width: 500, height: 400 },
    z: 1,
    source: { kind: "table", path: "orders/dataset.json", datasetId: "stock", tableId: "item" },
  };
  const keep = vi.fn(async () => ({ kept: true }));
  const read = vi.fn(async ({ expectedDatasetId }: { expectedDatasetId?: string }) => {
    if (!keep.mock.calls.length)
      throw collectionsRefusalError({ kind: "unclaimed", words: "Choose a computer." });
    if (expectedDatasetId === "stock") throw new Error("This dataset has moved.");
    throw new Error("Unscoped read.");
  });
  const subscribe = () => () => {};
  vi.stubGlobal("dohcDesktop", {
    dataset: read,
    keepCollectionsHere: keep,
    onAutomationRunsChanged: subscribe,
    onCollectionAutomationsChanged: subscribe,
    onCollectionRulesChanged: subscribe,
    onCollectionRecordsChanged: subscribe,
    onCollectionCopyChanged: subscribe,
    onCloudSessionChanged: subscribe,
  });
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasLive expanded={false} ctx={ctx} placement={placement} focused visible />
    </WorkspaceSessionProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Use this computer" }));
  expect(keep).toHaveBeenCalledExactlyOnceWith({ workspaceId: "home" });
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  await screen.findByRole("button", { name: "Try again" });
  expect(read.mock.calls.map(([input]) => input.expectedDatasetId)).toEqual([
    "stock",
    "stock",
    "stock",
  ]);
  expect(screen.queryByTestId("collection-page")).toBeNull();
});

it("re-renders a table widget for its source, view, width and History action", () => {
  probe.on = true;
  const stable = { open: vi.fn(), report: vi.fn(), notice: vi.fn(), refresh: vi.fn() };
  const ctx = { workspaceId: "home", revision: 1, ...stable } as unknown as CanvasContext;
  const source = {
    kind: "table",
    path: "orders/dataset.json",
    datasetId: "stock",
    tableId: "item",
  };
  const placement = { id: "slot", bounds: { x: 0, y: 0, width: 500, height: 400 }, z: 1, source };
  const live = (
    next: Partial<Placement>,
    more: {
      ctx?: CanvasContext;
      expanded?: boolean;
      focused?: boolean;
      offerHistory?: ComponentProps<typeof CanvasLive>["offerHistory"];
    } = {},
  ) => (
    <CanvasLive
      expanded={more.expanded ?? false}
      ctx={more.ctx ?? ctx}
      placement={{ ...placement, ...next } as Placement}
      offerHistory={more.offerHistory}
      focused={more.focused ?? false}
      visible
    />
  );
  const view = render(live({}));
  view.rerender(live({}, { focused: true }));
  view.rerender(live({ bounds: { x: 40, y: 90, width: 500, height: 400 }, z: 7 }));
  view.rerender(live({}, { ctx: { ...ctx, revision: 2, title: "Fair" } }));
  expect(probe.views).toHaveLength(1);
  view.rerender(live({ bounds: { x: 0, y: 0, width: 600, height: 400 } }));
  expect(probe.views.at(-1)).toMatchObject({ compact: false });
  view.rerender(
    live({ source: { ...source, view: { kind: "table", search: "jam" } } as Placement["source"] }),
  );
  expect(probe.views.at(-1)).toMatchObject({ value: { search: "jam" } });
  const viewWithSearch = probe.views.at(-1) as {
    addRecordToCanvas(recordId: string | number, title: string): void;
  };
  viewWithSearch.addRecordToCanvas(0, "Apricot jam");
  expect(stable.open).toHaveBeenCalledExactlyOnceWith({
    ...source,
    recordId: 0,
    name: "Apricot jam",
  });
  expect(probe.views).toHaveLength(3);
  view.rerender(live({}));
  const offerHistory = vi.fn();
  view.rerender(live({}, { offerHistory }));
  expect(probe.views.at(-1)).toMatchObject({ offerHistory });
  view.rerender(live({}));
  expect(probe.views.at(-1)).toMatchObject({ offerHistory: undefined });
  // A narrow list has room for its table when it expands.
  view.rerender(live({}, { expanded: true }));
  expect(probe.views.at(-1)).toMatchObject({ compact: false });
  view.rerender(live({ source: { ...source, kind: "table", recordId: 0 } }));
  expect(probe.views.at(-1)).toBeUndefined();
});

it("routes schedule settings from a table widget to Automations instead of Agents", () => {
  probe.on = true;
  const openSettings = vi.fn();
  const ctx = {
    workspaceId: "home",
    revision: 1,
    open: vi.fn(),
    report: vi.fn(),
    notice: vi.fn(),
    refresh: vi.fn(),
    openSettings,
  } as unknown as CanvasContext;
  const placement: Placement = {
    id: "slot",
    bounds: { x: 0, y: 0, width: 500, height: 400 },
    z: 1,
    source: {
      kind: "table",
      path: "orders/dataset.json",
      datasetId: "stock",
      tableId: "item",
    },
  };
  render(<CanvasLive expanded={false} ctx={ctx} placement={placement} focused visible />);
  expect(probe.onOpenScheduleSettings).toBeTypeOf("function");
  probe.onOpenScheduleSettings?.();
  expect(openSettings).toHaveBeenCalledExactlyOnceWith("automations");
});

it("says only that the app stopped when it crashes while its automatic updates are turning on", async () => {
  const report = vi.fn();
  const ctx = {
    workspaceId: "home",
    open: vi.fn(),
    report,
    refresh: vi.fn(),
  } as unknown as CanvasContext;
  const placement = appPlacement("orders");
  let emit!: (event: AppViewEvent) => void;
  const turningOn = deferred<never>();
  const appView = vi.fn(async (input: { action: string; viewId?: string }) => {
    if (input.action === "open")
      return { ...openedOrders(input.viewId), liveReload: true, autoUpdate: true, visitors: false };
    if (input.action === "liveReload") return turningOn.promise;
    return { kind: "closed", viewId: input.viewId };
  });
  vi.stubGlobal("dohcDesktop", {
    appView,
    onWorkspaceActivity: () => () => {},
    onAppViewEvent: (listener: typeof emit) => {
      emit = listener;
      return () => {};
    },
    getSitePackage: async () => ({ root: "orders", title: "Order form" }),
    onLocalAppsChanged: () => () => {},
    publishOwnerApp: async () => ({
      kind: "localChecked",
      review: "approved",
      approval: null,
      ended: [],
    }),
  });
  render(
    <WorkspaceSessionProvider workspaceId="home">
      <CanvasLive expanded={false} ctx={ctx} placement={placement} focused visible />
    </WorkspaceSessionProvider>,
  );
  const guest = await screen.findByTestId("app-view-webview");
  const viewId = guest.dataset.cvView!;
  // The app's own document loads in the frame the bootstrap page adds, so its automatic updates turn on.
  act(() => {
    guest.dispatchEvent(
      Object.assign(new Event("did-frame-navigate"), { isMainFrame: false, url: "about:srcdoc" }),
    );
    guest.dispatchEvent(Object.assign(new Event("did-frame-finish-load"), { isMainFrame: false }));
  });
  await vi.waitFor(() =>
    expect(appView).toHaveBeenCalledWith(
      expect.objectContaining({ action: "liveReload", on: true }),
    ),
  );
  // The app throws as it starts, before main answers. Its view closes, so main then refuses.
  act(() => emit({ viewId, kind: "app-crashed", message: "TypeError: trips is undefined" }));
  await screen.findByText("This app stopped working.");
  await act(async () => {
    turningOn.reject(new Error("Open this app before turning on live reload."));
    await turningOn.promise.catch(() => undefined);
  });
  expect(report.mock.calls.map(([message]) => message)).toEqual(["This app stopped working."]);
});
