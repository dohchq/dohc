// @vitest-environment jsdom
import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  isCommandAvailable,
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
  // A copy left from a membership makes pages and imports at Edit, and no
  // folder or Collection.
  it("offers no creates in a copy left from a membership", () => {
    for (const access of ["edit", "comment"] as const) {
      const shareView = { access, ended: false, membership: true };
      expect(
        CREATE_COMMANDS.filter((id) => isCommandAvailable(id, { ...context, shareView })),
      ).toEqual([]);
    }
  });

  // Another account's level is not this one's, so nothing is offered until Switch account succeeds.
  it("offers no creates in a received share while another account is signed in", () => {
    const current = {
      ...context,
      shareView: {
        access: "edit" as const,
        ended: false,
        writer: "other" as const,
      },
    };
    expect(CREATE_COMMANDS.filter((id) => isCommandAvailable(id, current))).toEqual([]);
    expect(
      paletteCommandRows(current)
        .map((row) => row.id)
        .filter((id) => CREATE_COMMANDS.includes(id)),
    ).toEqual([]);
  });
});
