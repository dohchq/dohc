// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACCESS_STATE,
  SAVE_STATE,
  StateMark,
  type AccessStateKey,
  type SaveStateKey,
} from "./StateMark";

afterEach(cleanup);

const KEYS = Object.keys(SAVE_STATE) as SaveStateKey[];

describe("StateMark", () => {
  it("fills the mark only for a state the file on disk has settled", () => {
    // "saved" is reported by the engine lease only after the settle that
    // covers the newest local edit, and by the draft hook and Settings only
    // after their write returned. Every other state is still working, held
    // by something, or needs the person, so none of them may read as done.
    // "reloaded" stands in for "saved" only over a saved document that just
    // opened the file as it is on disk.
    const settled = KEYS.filter((key) => SAVE_STATE[key].mark === "settled");
    expect(settled).toEqual(["saved", "reloaded"]);
    // "Saved" has one meaning: the file on disk has the edit.
    const claimsSaved = KEYS.filter((key) => SAVE_STATE[key].label.startsWith("Saved"));
    expect(claimsSaved).toEqual(["saved"]);
  });

  it("settles an access list only when main checked it within its window", () => {
    // Stale is the last list dohc received, and unknown is no list at all:
    // neither may read as done, and unknown must never read as no access.
    expect(
      (Object.keys(ACCESS_STATE) as AccessStateKey[]).filter(
        (key) => ACCESS_STATE[key].mark === "settled",
      ),
    ).toEqual(["access-fresh"]);
    // A stale list is settled but old: no check runs for it, so it never
    // takes the ring that says dohc is still working.
    expect(ACCESS_STATE["access-stale"].mark).toBe("dated");
    expect(ACCESS_STATE["access-unknown"].mark).toBe("attention");
    render(<StateMark testId="mark" state="unknown" shown="access-unknown" />);
    const chip = screen.getByTestId("mark");
    expect(chip.getAttribute("data-state")).toBe("unknown");
    expect(chip.textContent).toBe("Unknown");
    expect(chip.getAttribute("title")).toContain("This does not mean no one has access.");
  });
});
