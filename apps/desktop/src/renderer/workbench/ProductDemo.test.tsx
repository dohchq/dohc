// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LinksConnectionsResult } from "../../../../../packages/workspace-contracts/src/links";
import { parseAutomationsFile } from "../../../../../packages/workspace-contracts/src/automations";
import { DEMO_APPS, demoAppDatasets } from "../../../../site/src/demoApps";
import { demoCollectionAt } from "../../../../site/src/demoCollection";
import { seedDemoChat } from "../../../../site/src/demoChat";
import { demoConnections } from "../../../../site/src/demoDesktopBridge";
import { DEMO_AUTOMATIONS, DEMO_AUTOMATION_FILES } from "../../../../site/src/demoWorkspace";
import { ProductDemo } from "../../../../site/src/ProductDemo";

// jsdom has no IndexedDB, so the demo would warn that this browser cannot
// keep its images. Browsers the site supports have it.
vi.hoisted(() => {
  Object.defineProperty(window, "indexedDB", { configurable: true, value: {} });
});

vi.mock("../editor/MarkdownEditor", () => ({ MarkdownEditor: () => null }));
// The site's build bundles each demo app; this test only needs the frame.
vi.mock("../../../../site/src/demoAppBundles", () => ({
  loadDemoAppBundle: async () => ({ script: "", style: "" }),
}));

// Records each bridge method a view asks for that the demo bridge lacks. One
// proxy per bridge, since views key their stores by the bridge they read.
const missing = new Set<string>();
vi.hoisted(() => {
  let proxy: object | undefined;
  Object.defineProperty(window, "dohcDesktop", {
    configurable: true,
    set: (bridge: object | undefined) => {
      proxy =
        bridge &&
        new Proxy(bridge, {
          get(target, key) {
            if (typeof key === "string" && !(key in target))
              (globalThis as { demoMissing?: Set<string> }).demoMissing?.add(key);
            return Reflect.get(target, key);
          },
        });
    },
    get: () => proxy,
  });
});
(globalThis as { demoMissing?: Set<string> }).demoMissing = missing;

beforeEach(() => {
  localStorage.clear();
  // A desktop-width window: every query matches but the phone's.
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query !== "(max-width: 720px)",
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("keeps a demo Explorer collision in Notices after the toast closes", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const shadow = host.attachShadow({ mode: "open" });
  const container = document.createElement("div");
  shadow.append(container);
  render(<ProductDemo />, { container });
  const demo = within(container);
  fireEvent.click(demo.getByRole("button", { name: "New folder" }));
  const input = demo.getByTestId("tree-edit-input");
  fireEvent.change(input, { target: { value: "Budget.md" } });
  fireEvent.keyDown(input, { key: "Enter" });

  const toast = await demo.findByTestId("workspace-shell-error");
  expect(toast.textContent).toContain("A folder already exists at Budget.md");
  expect(within(toast).getByRole("button", { name: "Copy details" })).toBeTruthy();
  fireEvent.click(within(toast).getByRole("button", { name: "Dismiss workspace error" }));
  expect(demo.queryByTestId("workspace-shell-error")).toBeNull();
  const rail = within(demo.getByRole("navigation", { name: "Activity bar" }));
  fireEvent.click(rail.getByRole("button", { name: "Notices, 1 unread" }));
  expect(rail.getByText("A folder already exists at Budget.md").getRootNode()).toBe(shadow);
  const copy = demo.getByRole("button", { name: "Copy details" });
  fireEvent.pointerDown(copy, { bubbles: true, composed: true });
  expect(demo.getByRole("button", { name: "Copy details" })).toBe(copy);
  fireEvent.pointerDown(demo.getByRole("button", { name: "New page" }), {
    bubbles: true,
    composed: true,
  });
  expect(demo.queryByTestId("notice-center")).toBeNull();
  fireEvent.click(demo.getByRole("button", { name: "Notices, 1 unread" }));
  const dismiss = demo.getByRole("button", { name: "Dismiss notice" });
  fireEvent.pointerDown(dismiss, { bubbles: true, composed: true });
  expect(demo.getByRole("button", { name: "Dismiss notice" })).toBe(dismiss);
  fireEvent.click(dismiss);
  expect(demo.queryByText("A folder already exists at Budget.md")).toBeNull();
  expect(demo.getByRole("button", { name: "Notices" })).toBeTruthy();
  host.remove();
});

it("opens every view, a Group, the Graph tab, the Collection, and the app on the demo bridge", async () => {
  missing.clear();
  const host = document.createElement("div");
  document.body.append(host);
  const shadow = host.attachShadow({ mode: "open" });
  const container = document.createElement("div");
  shadow.append(container);
  render(<ProductDemo />, { container });
  const demo = within(container);
  const rail = within(demo.getByRole("navigation", { name: "Activity bar" }));
  expect(demo.queryByText("Open editors")).toBeNull();
  const openChats = () => {
    const chatsButton = rail.getByTestId("activity-chats");
    if (chatsButton.getAttribute("aria-pressed") !== "true") fireEvent.click(chatsButton);
    fireEvent.click(demo.getByTestId("chats-open-tab"));
  };

  openChats();
  expect(demo.getByRole("tab", { name: "Chats", selected: true })).toBeTruthy();
  // Archive a Group from its menu, then put it back with the notice's Undo.
  const overview = () => within(demo.getByTestId("chats-view"));
  const bookingsRow = () =>
    overview().queryByText("bookings")?.closest("[data-testid='chats-channel']") ?? null;
  await demo.findByTestId("chats-view");
  await waitFor(() => expect(bookingsRow()).toBeTruthy());
  fireEvent.contextMenu(bookingsRow()!, { clientX: 40, clientY: 60 });
  fireEvent.click(await demo.findByTestId("chat-row-menu-archive"));
  await waitFor(() => expect(bookingsRow()).toBeNull());
  fireEvent.click(await demo.findByRole("button", { name: "Undo" }));
  await waitFor(() => expect(bookingsRow()).toBeTruthy());
  // lisbon-trip has posts and a Chat lane.
  fireEvent.click(await overview().findByText("lisbon-trip"));
  fireEvent.click(await demo.findByTestId("chats-group-lane-chat"));
  await waitFor(() =>
    expect(demo.getByTestId("chats-group-lane-chat").getAttribute("aria-selected")).toBe("true"),
  );
  fireEvent.click(rail.getByTestId("activity-explorer"));
  const appsToggle = () => demo.getByRole("button", { name: "Apps" });
  fireEvent.click(appsToggle());
  expect(appsToggle().getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(rail.getByTestId("activity-search"));
  const searchInput = demo.getByTestId("search-input");
  expect(searchInput).toBeTruthy();
  expect(demo.getByTestId("file-tree").closest("[aria-hidden='true']")).toBeTruthy();
  fireEvent.keyDown(searchInput, { key: "Escape" });
  expect(demo.queryByTestId("search-input")).toBeNull();
  expect(demo.getByTestId("file-tree").closest("[aria-hidden='true']")).toBeNull();
  expect(appsToggle().getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(appsToggle());
  expect(appsToggle().getAttribute("aria-expanded")).toBe("true");
  openChats();
  await demo.findByTestId("chats-view");
  fireEvent.click(await overview().findByText("bookings"));
  expect(await demo.findByPlaceholderText("Post to #bookings")).toBeTruthy();
  fireEvent.click(rail.getByTestId("activity-history"));
  expect(rail.getByTestId("activity-history").getAttribute("aria-pressed")).toBe("true");
  expect(demo.getByTestId("side-panel").textContent).toContain("History");
  fireEvent.click(rail.getByTestId("activity-graph"));
  expect(demo.getByRole("tab", { name: "Graph", selected: true })).toBeTruthy();
  fireEvent.pointerDown(demo.getByRole("tab", { name: /Guests/ }), { button: 0 });
  expect((await demo.findAllByText("Arrives")).length).toBeGreaterThan(0);
  fireEvent.pointerDown(demo.getByRole("tab", { name: /Trip planner/ }), { button: 0 });
  expect(demo.getByRole("tab", { name: /Trip planner/ }).textContent).toContain(
    DEMO_APPS[0]!.icon!,
  );
  await waitFor(() => expect(container.querySelector("iframe[title='Trip planner']")).toBeTruthy());
  fireEvent.click(rail.getByTestId("activity-explorer"));
  const appsRegion = within(demo.getByRole("region", { name: "Apps" }));
  const demoAppRow = () =>
    appsRegion
      .getAllByTestId("sidebar-app-row")
      .find((row) => row.dataset.appRoot === DEMO_APPS[0]!.root)!;
  expect(demoAppRow().textContent).toContain(DEMO_APPS[0]!.icon!);
  expect(demoAppRow().textContent).toContain(DEMO_APPS[0]!.summary!);
  expect(demoAppRow().dataset.pinned).toBe("true");
  fireEvent.contextMenu(demoAppRow());
  fireEvent.click(await demo.findByTestId("explorer-menu-item-unpin"));
  await waitFor(() => expect(demoAppRow().dataset.pinned).toBeUndefined());

  fireEvent.click(rail.getByRole("button", { name: "Settings" }));
  expect((await demo.findByTestId("workspace-shell-notice")).textContent).toContain(
    "The demo has no settings",
  );
  expect([...missing]).toEqual([]);
  host.remove();
});

it("opens on the Graph at phone width, and a view from the bottom bar gives way to what it opens", async () => {
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const host = document.createElement("div");
  document.body.append(host);
  const shadow = host.attachShadow({ mode: "open" });
  const container = document.createElement("div");
  shadow.append(container);
  render(<ProductDemo />, { container });
  const demo = within(container);
  expect(demo.queryByRole("navigation", { name: "Activity bar" })).toBeNull();
  expect(demo.getByRole("tab", { name: /Graph/, selected: true })).toBeTruthy();

  const bar = within(demo.getByRole("navigation", { name: "Views" }));
  fireEvent.click(bar.getByRole("button", { name: "Notices" }));
  expect(bar.getByRole("dialog", { name: "Notices" }).getRootNode()).toBe(shadow);
  fireEvent.click(bar.getByRole("button", { name: "Notices" }));
  const editor = container.querySelector("main")!;
  expect(editor.hasAttribute("inert")).toBe(false);
  fireEvent.click(bar.getByRole("button", { name: "Files" }));
  expect(bar.getByRole("button", { name: "Files" }).getAttribute("aria-current")).toBe("page");
  expect(editor.hasAttribute("inert")).toBe(true);
  fireEvent.click(
    await demo.findByRole("treeitem", {
      name: "bookings",
    }),
  );
  expect(demo.getByRole("tab", { name: /Bookings/, selected: true })).toBeTruthy();
  expect(bar.getByRole("button", { name: "Files" }).getAttribute("aria-current")).toBeNull();
  expect(editor.hasAttribute("inert")).toBe(false);

  // The Graph button comes back to the Graph even with a panel open over it.
  fireEvent.click(bar.getByRole("button", { name: "History" }));
  fireEvent.click(bar.getByRole("button", { name: "Graph" }));
  expect(demo.getByRole("tab", { name: /Graph/, selected: true })).toBeTruthy();
  expect(bar.getByRole("button", { name: "Graph" }).getAttribute("aria-current")).toBe("page");
  host.remove();
});

it("writes its automations, app bindings, and Graph connections as dohc reads them", () => {
  const entries = DEMO_AUTOMATION_FILES.flatMap((file) => {
    const parsed = parseAutomationsFile(file.text);
    expect(parsed.status).toBe("read");
    return parsed.status === "read" ? parsed.entries : [];
  });
  expect(entries.map((entry) => entry.status)).toEqual(DEMO_AUTOMATIONS.map(() => "valid"));
  for (const [index, automation] of DEMO_AUTOMATIONS.entries()) {
    const entry = entries[index]!;
    expect(DEMO_AUTOMATION_FILES.find((file) => file.path === automation.path)).toBeTruthy();
    expect(entry.status === "valid" && entry.automation).toMatchObject({
      id: automation.id,
      name: automation.name,
      when: { kind: "field-changed", field: automation.field },
      do: [{ kind: "post", text: automation.post, group: automation.group }],
    });
  }
  for (const app of DEMO_APPS)
    for (const use of demoAppDatasets(app)) {
      const names = demoCollectionAt(use.datasetPath).description.operations.map((op) => op.name);
      expect(names).toEqual(expect.arrayContaining(use.operations));
    }
  expect(() => LinksConnectionsResult.parse(demoConnections(seedDemoChat(0)))).not.toThrow();
});
