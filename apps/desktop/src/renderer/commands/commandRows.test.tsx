// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EDITOR_MENU_COMMANDS,
  MENU_COMMANDS,
  WORKBENCH_MENU_COMMANDS,
  isEditorMenuCommand,
} from "../../ipc/channels";
import type { ShareViewWriteScope } from "../../workspaces/shareWriteGate";
import { CommandPalette } from "../CommandPalette";
import mainPalette from "./commandRows.main.json";
import {
  COMMAND_ROWS,
  isCommandAvailable,
  isStaticCommandId,
  paletteCommandRows,
  pinnedAppCommandId,
  type CommandContext,
  type CommandId,
} from "./commandRows";

afterEach(cleanup);

const context: CommandContext = {
  shareView: null,
  activeDocumentKind: null,
  activeDocumentShareable: false,
  pinnedApps: [],
  updateStatus: null,
};
const mainContext: CommandContext = { ...mainPalette.context, updateStatus: "ready" };
const viewShare: ShareViewWriteScope = { access: "view", ended: false };
const editShare: ShareViewWriteScope = { access: "edit", ended: false };
const CREATE_COMMANDS: readonly CommandId[] = [
  "new-file",
  "new-file-at-path",
  "new-drawing",
  "new-folder",
  "new-collection",
  "import-files",
];

describe("command availability", () => {
  it.each<[string, ShareViewWriteScope | null, readonly CommandId[]]>([
    ["an ordinary workspace", null, CREATE_COMMANDS],
    [
      "an Edit share view",
      editShare,
      ["new-file", "new-file-at-path", "new-drawing", "new-collection", "import-files"],
    ],
    ["a Comment share view", { access: "comment", ended: false }, []],
    ["a View share view", viewShare, []],
    ["an ended Edit share view", { access: "edit", ended: true }, []],
    ["a share view whose grant cannot be read", { access: null, ended: false }, []],
  ])("%s offers only the creates and imports its handlers take", (_name, shareView, expected) => {
    const current = { ...context, shareView };
    expect(CREATE_COMMANDS.filter((id) => isCommandAvailable(id, current))).toEqual(expected);
    expect(
      paletteCommandRows(current)
        .map((row) => row.id)
        .filter((id) => CREATE_COMMANDS.includes(id)),
    ).toEqual(expected);
  });

  it.each<[string, ShareViewWriteScope, "admin" | "member" | undefined, readonly CommandId[]]>([
    [
      "a member at Edit",
      { access: "edit", ended: false, membership: true },
      "member",
      ["new-file", "new-file-at-path", "new-drawing", "import-files"],
    ],
    [
      "an admin at Edit",
      { access: "edit", ended: false, membership: true },
      "admin",
      CREATE_COMMANDS,
    ],
    [
      "a member whose role is not known yet",
      { access: "edit", ended: false, membership: true },
      undefined,
      ["new-file", "new-file-at-path", "new-drawing", "import-files"],
    ],
    ["an admin at Comment", { access: "comment", ended: false, membership: true }, "admin", []],
  ])(
    "in a joined workspace, %s gets only the creates the level and role allow",
    (_name, shareView, memberRole, expected) => {
      const current = { ...context, shareView, memberRole };
      expect(CREATE_COMMANDS.filter((id) => isCommandAvailable(id, current))).toEqual(expected);
    },
  );

  // Another account's level is not this one's, so nothing is offered until Switch account succeeds.
  it("offers no creates in a joined workspace while another account is signed in", () => {
    const current = {
      ...context,
      shareView: {
        access: "edit" as const,
        ended: false,
        membership: true,
        writer: "other" as const,
      },
      memberRole: "admin" as const,
    };
    expect(CREATE_COMMANDS.filter((id) => isCommandAvailable(id, current))).toEqual([]);
    expect(
      paletteCommandRows(current)
        .map((row) => row.id)
        .filter((id) => CREATE_COMMANDS.includes(id)),
    ).toEqual([]);
  });

  it.each([null, "code", "drawing", "markdown", "html"])(
    "source toggle with active kind %s",
    (activeDocumentKind) => {
      const current = { ...context, activeDocumentKind };
      const shows = activeDocumentKind === "markdown" || activeDocumentKind === "html";
      expect(isCommandAvailable("toggle-markdown-source", current)).toBe(shows);
      expect(paletteCommandRows(current).some((row) => row.id === "toggle-markdown-source")).toBe(
        shows,
      );
    },
  );

  it.each([false, true])(
    "Share… when the active file is shareable: %s",
    (activeDocumentShareable) => {
      const current = { ...context, activeDocumentShareable };
      expect(isCommandAvailable("share-file", current)).toBe(activeDocumentShareable);
      const rows = paletteCommandRows(current).filter((row) => row.id === "share-file");
      expect(rows.map(({ id, label }) => ({ id, label }))).toEqual(
        activeDocumentShareable ? [{ id: "share-file", label: "Share…" }] : [],
      );
    },
  );

  it.each<[ShareViewWriteScope | null, boolean]>([
    [null, true],
    [{ ...editShare, membership: true }, true],
    [viewShare, false],
    [editShare, false],
  ])("Chats and Sharing with share view %j have availability %s", (shareView, available) => {
    const current = { ...context, shareView };
    for (const id of ["show-chats", "show-sharing"] as const) {
      expect(isCommandAvailable(id, current)).toBe(available);
      expect(paletteCommandRows(current).some((row) => row.id === id)).toBe(available);
    }
  });

  it("pinned app rows keep encoded ids, labels, order, and membership", () => {
    const pinnedApps = [
      { root: "apps/旅行 plan", label: "Travel" },
      { root: "second#app", label: "Second" },
    ];
    for (const shareView of [null, viewShare]) {
      const current = { ...context, shareView, pinnedApps };
      const rows = paletteCommandRows(current);
      const cloudIndex = rows.findIndex((row) => row.id === "connect-cloud");
      expect(
        rows.slice(cloudIndex - 2, cloudIndex).map(({ id, label }) => ({ id, label })),
      ).toEqual([
        { id: "show-app-view:apps%2F%E6%97%85%E8%A1%8C%20plan", label: "Open Travel" },
        { id: "show-app-view:second%23app", label: "Open Second" },
      ]);
      for (const app of pinnedApps)
        expect(isCommandAvailable(pinnedAppCommandId(app.root), current)).toBe(true);
    }
    expect(isCommandAvailable(pinnedAppCommandId(pinnedApps[0].root), context)).toBe(false);
    expect(paletteCommandRows(context).some((row) => row.availability === "pinnedApp")).toBe(false);
  });
});

describe("command inventory", () => {
  it("every application menu id names a row, opens the palette, or goes to the focused editor", () => {
    const unknownIds = MENU_COMMANDS.filter(
      (id) => id !== "command-palette" && !isStaticCommandId(id) && !isEditorMenuCommand(id),
    );
    expect(unknownIds).toEqual([]);
    expect(EDITOR_MENU_COMMANDS.filter((id) => isStaticCommandId(id))).toEqual([]);
  });

  it("checks the five global workbench command ids without changing their dispatch", () => {
    const globalCommands = [
      "connect-cloud",
      "settings",
      "check-updates",
      "install-update",
      "toggle-theme",
    ] as const satisfies readonly (CommandId & (typeof WORKBENCH_MENU_COMMANDS)[number])[];
    for (const id of globalCommands) expect(isStaticCommandId(id)).toBe(true);
    expect(isStaticCommandId("open-history")).toBe(false);
  });

  it("offers the sidebar views and workspace search by name", () => {
    const rows = paletteCommandRows(context).filter(
      (row) => row.id.startsWith("show-") || row.id === "open-home",
    );
    expect(rows.map(({ id, label }) => ({ id, label }))).toEqual([
      { id: "show-explorer", label: "Show Files" },
      { id: "show-chats", label: "Open Chats" },
      { id: "show-search", label: "Search in workspace" },
      { id: "show-graph", label: "Open Graph" },
      { id: "show-history", label: "Open History" },
      { id: "show-sharing", label: "Open Sharing" },
      { id: "open-home", label: "Open Home" },
    ]);
  });

  it("tags only the matching capability already issued on this base", () => {
    expect(
      paletteCommandRows(mainContext)
        .filter((row) => row.capabilityId)
        .map(({ id, capabilityId }) => ({ id, capabilityId })),
    ).toEqual([
      { id: "new-folder", capabilityId: "folder.create" },
      { id: "workspace-apps", capabilityId: "app.member.list" },
    ]);
  });

  it("offers Update dohc while an update waits, and Restart to update once it is downloaded", () => {
    const updateRows = (updateStatus: CommandContext["updateStatus"]) =>
      paletteCommandRows({ ...context, updateStatus })
        .filter((row) => row.id.endsWith("-update") || row.id === "check-updates")
        .map((row) => row.label);
    expect(updateRows(null)).toEqual(["Check for updates"]);
    expect(updateRows("available")).toEqual(["Check for updates", "Update dohc"]);
    expect(updateRows("downloading")).toEqual(["Check for updates"]);
    expect(updateRows("ready")).toEqual(["Check for updates", "Restart to update"]);
  });

  it("rejects an unknown command rather than treating it as unavailable", () => {
    expect(() => isCommandAvailable("fake-command" as CommandId, context)).toThrow(
      "Unknown command: fake-command",
    );
  });

  it("renders main's generated labels in main's order for the fixed context", () => {
    const rows = paletteCommandRows(mainContext);
    expect(rows.map(({ id, label }) => ({ id, label }))).toEqual(mainPalette.rows);
    Element.prototype.scrollIntoView = vi.fn();
    render(
      <CommandPalette commands={rows.map((row) => ({ ...row, run: vi.fn() }))} onClose={vi.fn()} />,
    );
    expect(screen.getAllByRole("option").map((row) => row.textContent)).toEqual(
      mainPalette.rows.map((row) => row.label),
    );
  });

  it("uses plain action labels without prefixes, Toggle, or trailing periods", () => {
    for (const [id, row] of Object.entries(COMMAND_ROWS)) {
      expect(row.label, `${id}: no View:/Settings: prefix`).not.toMatch(/^(?:View|Settings):/i);
      expect(row.label, `${id}: no Toggle`).not.toMatch(/\bToggle\b/i);
      expect(row.label, `${id}: no trailing period`).not.toMatch(/\.$/);
    }
  });
});
