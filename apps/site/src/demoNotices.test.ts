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
      <nav data-testid="activity-bar">
        <div data-testid="notice-toasts"><div role="alert"></div></div>
        <div data-testid="notice-center" role="dialog"></div>
      </nav>
    </div>`;
});

it("anchors rail notices to bottom-left and toasts to bottom-right of the demo window", () => {
  const window = document.querySelector(".demo-window")!;
  expect(getComputedStyle(window).getPropertyValue("anchor-name")).toBe("--demo-window");
  const toasts = getComputedStyle(window.querySelector('[data-testid="notice-toasts"]')!);
  expect(toasts.position).toBe("fixed");
  expect(toasts.maxWidth).toContain("anchor-size(--demo-window");
  expect(toasts.right).toContain("anchor(--demo-window");
  expect(toasts.bottom).toContain("anchor(--demo-window");

  const center = getComputedStyle(window.querySelector('[data-testid="notice-center"]')!);
  expect(center.position).toBe("fixed");
  expect(center.maxWidth).toContain("anchor-size(--demo-window");
  expect(center.left).toContain("anchor(--demo-window");
  expect(center.bottom).toContain("anchor(--demo-window");
  expect(center.top).toBe("auto");
  expect(center.right).toBe("auto");

  const toast = window.querySelector('[role="alert"]')!;
  expect(getComputedStyle(toast).maxWidth).toBe("100%");
});
