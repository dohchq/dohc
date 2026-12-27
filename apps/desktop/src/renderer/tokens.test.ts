// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { IDENTITY_HUES } from "@dohc/workspace-contracts/agent-hues";
import { CSS_TOKEN_NAMES, identityHues, palette, type ThemeTokens } from "./tokens";
import { contrastRatio as contrast, mixHex as mix } from "./accentColor";
import css from "./styles.css?raw";

const SURFACES = ["bg", "panel", "panel2"] as const;

describe("WCAG AA contrast, both modes", () => {
  const names = {
    ...CSS_TOKEN_NAMES,
    subtle: "--dohc-subtle",
    match: "--dohc-match",
    success: "--dohc-success",
    warning: "--dohc-warning",
    danger: "--dohc-danger",
  };
  const PAIRS: Array<{
    fg: keyof typeof names;
    bg: keyof typeof names;
    min: number;
  }> = [
    // Agent names, timestamps and status labels appear on all three surfaces.
    ...(["ink", "agent", "subtle", "success", "warning", "danger"] as const).flatMap((fg) =>
      SURFACES.map((bg) => ({ fg, bg, min: 4.5 })),
    ),
    { fg: "muted", bg: "bg", min: 4.5 },
    // A menu's hints and empty line sit on its panel.
    { fg: "muted", bg: "panel", min: 4.5 },
    // A disabled primary or danger confirm: a subtle label on the line fill.
    // Disabled controls are exempt from AA.
    { fg: "subtle", bg: "line", min: 3.0 },
    // The find-match mark is an OPAQUE chip that must pop on every surface a
    // result row renders on: paper, the side panel and inset surfaces.
    // 3:1 is the graphical-object bar.
    { fg: "match", bg: "panel", min: 3.0 },
    { fg: "match", bg: "panel2", min: 3.0 },
    // A link is body text in the accent, on paper and in chat's panel.
    { fg: "accent", bg: "bg", min: 4.5 },
    { fg: "accent", bg: "panel", min: 4.5 },
    // Paper-colored text sits ON the mark, at AA like any other text.
    { fg: "bg", bg: "match", min: 4.5 },
    // A primary button's label uses the paper color.
    { fg: "bg", bg: "accent", min: 4.5 },
  ];

  for (const mode of ["light", "dark"] as const) {
    it(`${mode} token pairs clear their thresholds`, ({ onTestFinished }) => {
      const sheet = document.createElement("style");
      sheet.textContent = css;
      const root = document.documentElement;
      document.head.append(sheet);
      root.dataset.theme = mode;
      onTestFinished(() => {
        sheet.remove();
        delete root.dataset.theme;
      });
      const styles = getComputedStyle(root);
      const color = (key: keyof typeof names) => styles.getPropertyValue(names[key]).trim();
      // Native windows and diagram fallbacks use the palette directly.
      for (const key of Object.keys(CSS_TOKEN_NAMES) as (keyof ThemeTokens)[]) {
        expect(color(key), `${mode} ${key}`).toBe(palette[mode][key]);
      }
      for (const pair of PAIRS) {
        const ratio = contrast(color(pair.fg), color(pair.bg));
        expect(
          ratio,
          `${pair.fg} on ${pair.bg} (${mode}) = ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(pair.min);
      }
    });

    it(`${mode} identity hues read as text on paper and on their tint`, () => {
      for (const hue of IDENTITY_HUES) {
        const fg = identityHues[mode][hue];
        for (const surface of SURFACES) {
          const bg = palette[mode][surface];
          for (const [label, on] of [
            [surface, bg],
            [`${surface} tint`, mix(fg, bg, 0.15)],
          ] as const) {
            const ratio = contrast(fg, on);
            expect(
              ratio,
              `${hue} on ${label} (${mode}) = ${ratio.toFixed(2)}:1`,
            ).toBeGreaterThanOrEqual(4.5);
          }
        }
      }
    });
  }
});
