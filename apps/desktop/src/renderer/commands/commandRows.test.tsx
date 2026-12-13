// @vitest-environment jsdom
import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { EDITOR_MENU_COMMANDS, MENU_COMMANDS, isEditorMenuCommand } from "../../ipc/channels";
import type { ShareViewWriteScope } from "../../workspaces/shareWriteGate";
import {
  isCommandAvailable,
  isStaticCommandId,
  paletteCommandRows,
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
const viewShare: ShareViewWriteScope = { access: "view", ended: false };
const editShare: ShareViewWriteScope = { access: "edit", ended: false };
const CREATE_COMMANDS: readonly CommandId[] = [
  "new-file",
  "new-file-at-path",
  "new-drawing",
  "new-folder",
  "new-collection",
  "new-app",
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
      CREATE_COMMANDS.filter((id) => id !== "new-app"),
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
});

describe("command inventory", () => {
  it("every application menu id names a row, opens the palette, or goes to the focused editor", () => {
    const unknownIds = MENU_COMMANDS.filter(
      (id) => id !== "command-palette" && !isStaticCommandId(id) && !isEditorMenuCommand(id),
    );
    expect(unknownIds).toEqual([]);
    expect(EDITOR_MENU_COMMANDS.filter((id) => isStaticCommandId(id))).toEqual([]);
  });

  it("rejects an unknown command rather than treating it as unavailable", () => {
    expect(() => isCommandAvailable("fake-command" as CommandId, context)).toThrow(
      "Unknown command: fake-command",
    );
  });
});
