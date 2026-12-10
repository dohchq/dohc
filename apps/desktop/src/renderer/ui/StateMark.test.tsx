// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ViewActions } from "../fileInspectorUi";
import {
  ACCESS_STATE,
  PENDING_SHARE_WORDS_DELAY_MS,
  SAVE_STATE,
  StateMark,
  type AccessStateKey,
  type SaveStateKey,
} from "./StateMark";

afterEach(cleanup);

const KEYS = Object.keys(SAVE_STATE) as SaveStateKey[];

describe("StateMark", () => {
  it("does not promise History has a changed outside file", () => {
    expect(SAVE_STATE["changed-on-disk"].title).toBe("This file changed outside dohc.");
  });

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

  it("says Saving… over a lasting pending share once the save is slow", () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(
        <StateMark testId="mark" quietWhenCalm state="pending-share" shown="pending-share" />,
      );
      act(() => vi.advanceTimersByTime(PENDING_SHARE_WORDS_DELAY_MS));
      rerender(<StateMark testId="mark" quietWhenCalm state="saving" shown="saving" />);
      expect(screen.getByTestId("mark").textContent).toBe("Waiting to share");
      rerender(<StateMark testId="mark" quietWhenCalm slow state="saving" shown="saving" />);
      expect(screen.getByTestId("mark").className).not.toContain("sr-only");
      expect(screen.getByTestId("mark").textContent).toBe("Saving…");
      rerender(
        <StateMark testId="mark" quietWhenCalm state="pending-share" shown="pending-share" />,
      );
      expect(screen.getByTestId("mark").textContent).toBe("Waiting to share");
      expect(screen.getByTestId("mark").className).not.toContain("sr-only");
    } finally {
      vi.useRealTimers();
    }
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

  // jsdom lays nothing out, so this reads the rules that size the header: a
  // narrow row hides the chip's words, never Try again.
  it("keeps Try again whole beside a state mark", () => {
    const { container } = render(
      <ViewActions
        status={
          <StateMark
            testId="mark"
            truncate
            state="read-only"
            shown="read-only-transition"
            action={{ label: "Try again", run: () => undefined }}
          />
        }
      />,
    );
    const status = container.querySelector<HTMLElement>("[data-view-status]")!;
    // Each column is as narrow as its item allows, so the button's own minimum counts.
    expect(status.className).toContain("auto-cols-[minmax(auto,max-content)]");
    const retry = screen.getByTestId("mark-action");
    expect(retry.parentElement).toBe(status);
    expect(retry.className.split(" ")).toEqual(
      expect.arrayContaining(["shrink-0", "whitespace-nowrap"]),
    );
    expect(retry.closest(".truncate")).toBeNull();
    const chip = screen.getByTestId("mark");
    expect(chip.parentElement!.parentElement).toBe(status);
    expect(chip.parentElement!.className.split(" ")).toContain("min-w-[28px]");
    expect(chip.querySelector(".truncate")?.textContent).toBe("Read-only");
  });

  describe("cut short", () => {
    // jsdom lays nothing out, so the test says how wide the label is.
    function laidOut(scrollWidth: number, clientWidth: number) {
      return {
        scroll: vi.spyOn(Element.prototype, "scrollWidth", "get").mockReturnValue(scrollWidth),
        client: vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(clientWidth),
      };
    }
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    function description(chip: HTMLElement) {
      const ids = chip.getAttribute("aria-describedby");
      return ids === null
        ? null
        : ids
            .split(" ")
            .map((id) => document.getElementById(id)?.textContent)
            .join(" ");
    }
    it("takes focus, shows the whole label and its explanation, and closes on Escape", async () => {
      laidOut(300, 100);
      render(<StateMark testId="mark" state="pending-share" shown="pending-share" truncate />);
      const chip = screen.getByTestId("mark");
      expect(chip.getAttribute("tabindex")).toBe("0");
      expect(
        chip.getAttribute("title"),
        "the browser's own tooltip repeats this one a moment after hover",
      ).toBeNull();
      expect(screen.queryByRole("tooltip")).toBeNull();

      await userEvent.setup().tab();
      expect(document.activeElement).toBe(chip);
      expect(screen.getByRole("tooltip").textContent).toBe(
        "Waiting to shareYour edits are saved on this device. The shared file update is pending.",
      );
      expect(chip.textContent).toBe("Waiting to share");
      expect(description(chip)).toBe(SAVE_STATE["pending-share"].title);
      expect(description(chip), "the label is read twice").not.toContain("Waiting to share");

      fireEvent.keyDown(chip, { key: "Escape" });
      expect(screen.queryByRole("tooltip")).toBeNull();
      expect(description(chip)).toBeNull();
    });
  });
});
