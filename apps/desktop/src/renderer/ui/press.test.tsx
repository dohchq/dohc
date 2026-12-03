// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { compile } from "tailwindcss";
import { afterEach, expect, it } from "vitest";
import { DangerButton, GhostButton, IconButton, PrimaryButton, SecondaryButton } from "./controls";
import { MENU_ROW } from "./Menu";

afterEach(cleanup);

const THEME = `@theme inline {
  --color-selected: var(--dohc-selected);
  --color-accent-press: var(--accent-press);
  --color-danger-press: var(--danger-press);
}
@tailwind utilities;`;

// The selectors that set a fill on press, from the classes Tailwind builds,
// without the :active they all end in.
async function pressFills(className: string): Promise<string[]> {
  const { build } = await compile(THEME);
  const css = build(className.split(/\s+/));
  return [...css.matchAll(/^(\S[^{\n]*):active \{\n\s*background-color:/gm)].map((m) => m[1]!);
}

async function pressesWith(button: HTMLElement): Promise<Record<string, boolean>> {
  const fills = await pressFills(button.className);
  expect(fills.length).toBeGreaterThan(0);
  const pressed = () => fills.some((selector) => button.matches(selector));
  const states: Record<string, boolean> = { enabled: pressed() };
  button.setAttribute("aria-disabled", "true");
  states["aria-disabled"] = pressed();
  button.removeAttribute("aria-disabled");
  button.setAttribute("disabled", "");
  states.disabled = pressed();
  return states;
}

const ONLY_ENABLED = { enabled: true, "aria-disabled": false, disabled: false };

it("presses a menu row to the selected fill only while it can act", async () => {
  render(
    <button type="button" className={MENU_ROW}>
      Rename
    </button>,
  );
  expect(await pressesWith(screen.getByRole("button"))).toEqual(ONLY_ENABLED);
});

it("presses filled buttons away from the surface only while they can act", async () => {
  render(
    <>
      <PrimaryButton>Save</PrimaryButton>
      <PrimaryButton size="compact">Save now</PrimaryButton>
      <DangerButton>Delete</DangerButton>
      <DangerButton size="row">Remove</DangerButton>
      <SecondaryButton size="row">Open</SecondaryButton>
    </>,
  );
  for (const name of ["Save", "Save now", "Delete", "Remove", "Open"]) {
    expect(await pressesWith(screen.getByRole("button", { name })), name).toEqual(ONLY_ENABLED);
  }
});

it("presses quiet buttons to the selected fill only while they can act", async () => {
  render(
    <>
      <SecondaryButton>Cancel</SecondaryButton>
      <SecondaryButton size="compact">Older changes</SecondaryButton>
      <GhostButton>Change</GhostButton>
      <GhostButton size="toolbar">Filter</GhostButton>
      <IconButton aria-label="Close">x</IconButton>
    </>,
  );
  for (const name of ["Cancel", "Older changes", "Change", "Filter", "Close"]) {
    expect(await pressesWith(screen.getByRole("button", { name })), name).toEqual(ONLY_ENABLED);
  }
});
