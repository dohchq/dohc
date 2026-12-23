// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CsvControls } from "../CsvView";
import { DocumentControls, ViewActions } from "../fileInspectorUi";
import { ShellErrorReporter } from "../shell/useShellError";
import { WidgetFrame } from "./WidgetSettings";

const exportDocumentFile = vi.hoisted(() => vi.fn(async () => ({ path: "/tmp/Plan.md" })));
vi.mock("../bridge", () => ({ bridge: () => ({ exportDocumentFile }) }));

const report = vi.fn();
const onShare = vi.fn();

function note(props: {
  markdown?: string | null | Promise<string>;
  workspaceId?: string;
  path?: string;
  toggle?: Parameters<typeof DocumentControls>[0]["toggle"];
}) {
  return (
    <ShellErrorReporter.Provider value={report}>
      <WidgetFrame title="Plan" actions={[]}>
        <ViewActions
          onShare={onShare}
          status={<span className="sr-only">Saved</span>}
          actions={
            <DocumentControls
              toggle={props.toggle ?? null}
              menu={{
                workspaceId: props.workspaceId ?? "ws-1",
                path: props.path ?? "Plan.md",
                suggestedName: "Plan",
                getMarkdown: () => props.markdown ?? null,
              }}
            />
          }
        />
      </WidgetFrame>
    </ShellErrorReporter.Provider>
  );
}

async function openMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Widget settings" }));
  // jsdom counts the open popover menu as hidden, so it has no name.
  return within(screen.getByRole("menu", { hidden: true }));
}

beforeEach(() => {
  report.mockClear();
  onShare.mockClear();
  exportDocumentFile.mockClear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("a note widget shows only its … button, which holds every action in order", async () => {
  const user = userEvent.setup();
  const first = vi.fn();
  const latest = vi.fn();
  const view = render(
    note({
      markdown: "# Plan\n",
      toggle: { label: "Source", rowLabel: "View Markdown", onClick: first },
    }),
  );
  view.rerender(
    note({
      markdown: "# Plan\n",
      toggle: { label: "Source", rowLabel: "View Markdown", onClick: latest },
    }),
  );
  expect(screen.getAllByRole("button")).toHaveLength(1);

  let menu = await openMenu(user);
  expect(menu.getAllByRole("menuitem", { hidden: true }).map((row) => row.textContent)).toEqual([
    "View Markdown",
    "Copy as Markdown",
    "Export",
    "Share file",
  ]);
  await user.click(menu.getByRole("menuitem", { name: "View Markdown", hidden: true }));
  expect(first).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledOnce();

  menu = await openMenu(user);
  await user.click(menu.getByRole("menuitem", { name: "Share file", hidden: true }));
  expect(onShare).toHaveBeenCalledOnce();

  menu = await openMenu(user);
  await user.click(menu.getByRole("menuitem", { name: "Export", hidden: true }));
  await user.click(menu.getByRole("menuitem", { name: "Markdown…", hidden: true }));
  await waitFor(() =>
    expect(exportDocumentFile).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "markdown", content: "# Plan\n" }),
    ),
  );
});

it("a note widget reports a copy or export it can't make, since its menu has closed", async () => {
  const user = userEvent.setup();
  render(note({ markdown: null }));
  let menu = await openMenu(user);
  await user.click(menu.getByRole("menuitem", { name: "Copy as Markdown", hidden: true }));
  await waitFor(() =>
    expect(report).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: "dohc could not copy Plan as Markdown because it is not open.",
      }),
    ),
  );
  menu = await openMenu(user);
  await user.click(menu.getByRole("menuitem", { name: "Export", hidden: true }));
  await user.click(menu.getByRole("menuitem", { name: "PDF…", hidden: true }));
  await waitFor(() =>
    expect(report).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: "dohc could not export Plan because it is not open." }),
    ),
  );
  expect(exportDocumentFile).not.toHaveBeenCalled();
});

it("a note widget reports an export that fails after its menu closes", async () => {
  const user = userEvent.setup();
  exportDocumentFile.mockRejectedValueOnce(new Error("disk full"));
  render(note({ markdown: "# Plan\n" }));
  const menu = await openMenu(user);
  await user.click(menu.getByRole("menuitem", { name: "Export", hidden: true }));
  await user.click(menu.getByRole("menuitem", { name: "Markdown…", hidden: true }));
  await waitFor(() =>
    expect(report).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: "dohc could not export Plan." }),
    ),
  );
});

it("a note widget copies its own text when the same note is open elsewhere", async () => {
  const user = userEvent.setup();
  const writeText = vi.spyOn(navigator.clipboard, "writeText");
  render(note({ markdown: null }));
  const own = render(note({ markdown: "# Mine\n" }));
  await user.click(within(own.container).getByRole("button", { name: "Widget settings" }));
  await user.click(screen.getByRole("menuitem", { name: "Copy as Markdown", hidden: true }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith("# Mine\n"));
  expect(report).not.toHaveBeenCalled();
});

it.each(["closes", "shows another workspace"])(
  "a slow copy leaves the clipboard alone once its widget %s",
  async (leaves) => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText");
    const slow = Promise.withResolvers<string>();
    const view = render(note({ markdown: slow.promise }));
    const menu = await openMenu(user);
    await user.click(menu.getByRole("menuitem", { name: "Copy as Markdown", hidden: true }));
    if (leaves === "closes") view.unmount();
    else view.rerender(note({ markdown: "# Other\n", workspaceId: "ws-2" }));
    slow.resolve("# Left behind\n");
    await new Promise((done) => setTimeout(done));
    expect(writeText).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  },
);

it("a slow copy leaves the clipboard to a note copied after it", async () => {
  const user = userEvent.setup();
  const writeText = vi.spyOn(navigator.clipboard, "writeText");
  const slow = Promise.withResolvers<string>();
  for (const props of [
    { markdown: slow.promise, path: "Slow.md" },
    { markdown: "# Newer\n", path: "Newer.md" },
  ]) {
    const view = render(note(props));
    await user.click(within(view.container).getByRole("button", { name: "Widget settings" }));
    await user.click(screen.getByRole("menuitem", { name: "Copy as Markdown", hidden: true }));
  }
  await waitFor(() => expect(writeText).toHaveBeenCalledWith("# Newer\n"));
  slow.resolve("# Slow\n");
  await new Promise((done) => setTimeout(done));
  expect(writeText).toHaveBeenCalledOnce();
});

it("a note widget keeps an Edit it needs in sight, and shows none it can't use", async () => {
  const user = userEvent.setup();
  const onClick = vi.fn();
  const edit = { label: "Edit", startsEditing: true, onClick };
  const view = render(note({ markdown: "# Plan\n", toggle: { ...edit, disabled: true } }));
  expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  view.rerender(note({ markdown: "# Plan\n", toggle: edit }));
  await user.click(screen.getByRole("button", { name: "Edit" }));
  expect(onClick).toHaveBeenCalledOnce();
});

it("a CSV widget chooses Table or CSV text and imports from its … menu", async () => {
  const user = userEvent.setup();
  const onModeChange = vi.fn();
  const onImport = vi.fn();
  render(
    <WidgetFrame title="Prices" actions={[]}>
      <CsvControls mode="table" onModeChange={onModeChange} importable onImport={onImport} />
    </WidgetFrame>,
  );
  expect(screen.queryByRole("radiogroup")).toBeNull();
  let menu = await openMenu(user);
  expect(
    menu.getByRole("menuitemradio", { name: "Table", hidden: true }).getAttribute("aria-checked"),
  ).toBe("true");
  await user.click(menu.getByRole("menuitemradio", { name: "CSV text", hidden: true }));
  expect(onModeChange).toHaveBeenCalledWith("raw");
  menu = await openMenu(user);
  await user.click(menu.getByRole("menuitem", { name: "Import to SQLite", hidden: true }));
  expect(onImport).toHaveBeenCalledOnce();
});
