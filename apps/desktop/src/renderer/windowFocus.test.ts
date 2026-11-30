// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { tellWindowFocused } from "../testing/windowFocus";

afterEach(() => document.documentElement.removeAttribute("data-window-inactive"));

it("marks the page inactive while another window has focus", () => {
  expect(document.documentElement.hasAttribute("data-window-inactive")).toBe(false);
  tellWindowFocused(false);
  expect(document.documentElement.hasAttribute("data-window-inactive")).toBe(true);
  tellWindowFocused(true);
  expect(document.documentElement.hasAttribute("data-window-inactive")).toBe(false);
});
