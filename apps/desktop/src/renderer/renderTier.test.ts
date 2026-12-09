import { expect, it } from "vitest";
import css from "./styles.css?raw";

// The lite tier and an unfocused window are styled in styles.css alone.
it("holds looping motion still in an unfocused window", () => {
  const rule = css.match(/:root\[data-window-inactive\] :is\(([^)]*)\)[^{]*\{([^}]*)\}/);
  expect(rule?.[1]).toContain(".animate-spin");
  expect(rule?.[1]).toContain(".dohc-progress-slide");
  expect(rule?.[1]).toContain(".dohc-working-dots > i");
  expect(rule?.[2]).toContain("animation-play-state: paused !important");
});

it("ends motion and transitions under the lite tier, and drops the chat peek's mask", () => {
  const lite = css.slice(css.indexOf(":where(:root[data-render-tier='lite']) {"));
  expect(lite).toMatch(/animation-duration: 0\.001ms !important;/);
  expect(lite).toMatch(/animation-iteration-count: 1 !important;/);
  expect(lite).toMatch(/transition-duration: 0s !important;/);
  expect(css).toMatch(/:root\[data-render-tier='lite'\] \.dohc-chat-peek \{\s*mask-image: none;/);
  expect(css).toMatch(
    /:where\(:root\[data-render-tier='lite'\] \.dohc-progress-slide\) \{\s*width: 100% !important;/,
  );
});
