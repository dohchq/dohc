// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { setOwnPresentation } from "../workbench/actorPresentation";
import { HueControl } from "./SettingRow";

afterEach(() => {
  cleanup();
  setOwnPresentation(undefined);
});

const described = () =>
  screen.getAllByRole("radio").filter((swatch) => swatch.hasAttribute("aria-description"));

it("marks the color dohc picked until the person chooses one", () => {
  setOwnPresentation({ group: "own", hue: "teal", self: true });
  const { rerender } = render(
    <HueControl label="Your color" shape="person" value={null} onChange={vi.fn()} />,
  );
  const teal = screen.getByRole("radio", { name: "Teal" });
  expect(described()).toEqual([teal]);
  expect(teal.getAttribute("aria-description")).toBe("Picked by dohc");
  expect(teal.getAttribute("title")).toBe("Teal, picked by dohc");
  expect(teal.getAttribute("aria-checked")).toBe("false");
  expect(screen.getAllByRole("radio").filter((swatch) => swatch.tabIndex === 0)).toEqual([teal]);

  act(() => setOwnPresentation({ group: "own", hue: "rose", self: true }));
  expect(described()).toEqual([screen.getByRole("radio", { name: "Rose" })]);

  rerender(<HueControl label="Your color" shape="person" value="teal" onChange={vi.fn()} />);
  expect(described()).toEqual([]);
  expect(teal.getAttribute("aria-checked")).toBe("true");
  expect(teal.getAttribute("title")).toBe("Teal");
});

it("marks nothing when dohc has not picked a color, or for an agent", () => {
  const { rerender } = render(
    <HueControl label="Your color" shape="person" value={null} onChange={vi.fn()} />,
  );
  expect(described()).toEqual([]);

  act(() => setOwnPresentation({ group: "own", hue: "teal", self: true }));
  rerender(<HueControl label="Agent color" shape="agent" value="olive" onChange={vi.fn()} />);
  expect(described()).toEqual([]);
});
