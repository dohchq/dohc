// @vitest-environment jsdom
import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SHORTCUTS } from "../../shortcuts/shortcutRegistry";
import { keyboardGroups } from "./KeyboardSettings";

afterEach(cleanup);

const chordText = (keys: readonly string[]) => keys.join(" ");
const listed = (platform: string, devTools = true) =>
  keyboardGroups(platform, devTools).flatMap(({ heading, rows }) =>
    rows.flatMap((row) =>
      row.chords.map((keys) => `${heading} | ${row.name} | ${chordText(keys)}`),
    ),
  );
const meaning = (platform: string, chord: string) =>
  listed(platform)
    .filter((row) => row.endsWith(` | ${chord}`))
    .map((row) => row.split(" | ").slice(0, 2).join(": "));

describe("keyboard settings", () => {
  it.each(["win32", "darwin", "linux"])(
    "keeps each %s row's keys to one place, and each chord to one row under its heading",
    (platform) => {
      for (const { heading, rows } of keyboardGroups(platform, true)) {
        // One owner answers every key in a row, so its keys all work where the heading says.
        for (const row of rows)
          expect(
            new Set(row.ids.map((id) => SHORTCUTS[id].owner)).size,
            `${heading}: ${row.name}`,
          ).toBe(1);
        const chords = rows.flatMap((row) => row.chords.map(chordText));
        expect(new Set(chords).size, heading).toBe(chords.length);
      }
      // The only rows that join shortcuts are macOS's deletion keys, which the document's editor answers.
      const joined = keyboardGroups(platform, true).flatMap(({ rows }) =>
        rows.filter((row) => row.ids.length > 1),
      );
      expect(joined.map((row) => `${row.name}: ${row.ids.join(", ")}`)).toEqual(
        platform === "darwin"
          ? [
              "Delete backward: editor-backspace-word, editor-mac-backspace",
              "Delete forward: editor-delete-word, editor-mac-delete",
            ]
          : [],
      );
    },
  );

  it("says where a chord with two meanings works", () => {
    expect(meaning("win32", "Ctrl B")).toEqual([
      "Workbench: Show or hide sidebar",
      "Document: Bold",
    ]);
    expect(meaning("win32", "Ctrl K")).toEqual(["Workbench: Command palette", "Document: Link"]);
    expect(meaning("darwin", "⌘ Z")).toEqual(["Workbench: Undo restore", "Document: Undo"]);
    expect(meaning("win32", "Esc")).toEqual([
      "Find field: Close find",
      "Command palette and Go to: Dismiss",
    ]);
  });
});
