// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, expect, it } from "vitest";

// demo.css's own rules. Its @import and @source lines build the desktop's
// Tailwind styles, which jsdom can't, so the test leaves them out.
const demoRules = readFileSync(join(import.meta.dirname, "demo.css"), "utf8").replace(
  /^@(?:import|source) [^;]+;$/gmu,
  "",
);

beforeAll(() => {
  const style = document.createElement("style");
  style.textContent = demoRules;
  document.head.append(style);
  document.body.innerHTML = `
    <div class="demo-window">
      <header data-testid="titlebar" style="position: relative">
        <div data-testid="titlebar-right-group" style="position: absolute">
          <div data-testid="notice-toasts"><div role="alert"></div></div>
          <div data-testid="notice-center" role="dialog"></div>
        </div>
      </header>
    </div>`;
});

it("anchors the titlebar notices and toasts to the demo window", () => {
  const window = document.querySelector(".demo-window")!;
  expect(getComputedStyle(window).getPropertyValue("anchor-name")).toBe("--demo-window");
  for (const surface of window.querySelectorAll(
    '[data-testid="notice-toasts"], [data-testid="notice-center"]',
  )) {
    const style = getComputedStyle(surface);
    expect(style.position).toBe("fixed");
    expect(style.maxWidth).toContain("anchor-size(--demo-window");
    expect(style.right).toContain("anchor(--demo-window");
  }
  const toast = window.querySelector('[role="alert"]')!;
  expect(getComputedStyle(toast).maxWidth).toBe("100%");
});
