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
  markdown?: string | null;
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
                workspaceId: "ws-1",
                path: "Plan.md",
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
  // jsdom counts the open popover menu as hidden.
  return within(screen.getByRole("menu", { name: "Widget settings", hidden: true }));
}

beforeEach(() => {
  report.mockClear();
  onShare.mockClear();
  exportDocumentFile.mockClear();
});
afterEach(cleanup);

it("a note widget shows only its … button, which holds every action in order", async () => {
  const user = userEvent.setup();
  const first = vi.fn();
  const latest = vi.fn();
  const view = render(note({ markdown: "# Plan\n", toggle: { label: "Source", onClick: first } }));
  view.rerender(note({ markdown: "# Plan\n", toggle: { label: "Source", onClick: latest } }));
  expect(screen.getAllByRole("button")).toHaveLength(1);

  let menu = await openMenu(user);
  expect(menu.getAllByRole("menuitem", { hidden: true }).map((row) => row.textContent)).toEqual([
    "Source",
    "Copy as Markdown",
    "Export",
    "Share file",
  ]);
  await user.click(menu.getByRole("menuitem", { name: "Source", hidden: true }));
  expect(first).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledOnce();

  menu = await openMenu(user);
  await user.click(menu.getByRole("menuitem", { name: "Share file", hidden: true }));
  expect(onShare).toHaveBeenCalledOnce();

  menu = await openMenu(user);
  await user.click(menu.getByRole("menuitem", { name: "Export", hidden: true }));
  await user.click(menu.getByRole("menuitem", { name: "Export as Markdown…", hidden: true }));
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
  await user.click(menu.getByRole("menuitem", { name: "Export as PDF…", hidden: true }));
  await waitFor(() =>
    expect(report).toHaveBeenLastCalledWith(
      expect.objectContaining({ message: "dohc could not export Plan because it is not open." }),
    ),
  );
  expect(exportDocumentFile).not.toHaveBeenCalled();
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

it("a CSV widget chooses Table or Raw and imports from its … menu", async () => {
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
  expect(menu.getByRole("menuitemradio", { name: "Table", hidden: true }).getAttribute("aria-checked")).toBe(
    "true",
  );
  await user.click(menu.getByRole("menuitemradio", { name: "Raw", hidden: true }));
  expect(onModeChange).toHaveBeenCalledWith("raw");
  menu = await openMenu(user);
  await user.click(menu.getByRole("menuitem", { name: "Import to SQLite", hidden: true }));
  expect(onImport).toHaveBeenCalledOnce();
});
