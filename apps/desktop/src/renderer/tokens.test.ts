import { describe, expect, it } from "vitest";
import { IDENTITY_HUES } from "@dohc/workspace-contracts/agent-hues";
import { identityHues, palette, type ThemeTokens } from "./tokens";
import { contrastRatio as contrast, mixHex as mix } from "./accentColor";

const SURFACES = ["bg", "panel", "panel2"] as const;

function inkAlpha(token: string, name: string): number {
  const alpha = /^color-mix\(in srgb, var\(--dohc-ink\) (\d+)%, transparent\)$/.exec(token);
  expect(alpha, name).not.toBeNull();
  return Number(alpha![1]) / 100;
}

describe("WCAG AA contrast, both modes", () => {
  const PAIRS: Array<{
    fg: keyof ThemeTokens;
    bg: keyof ThemeTokens;
    min: number;
  }> = [
    { fg: "ink", bg: "bg", min: 4.5 },
    { fg: "muted", bg: "bg", min: 4.5 },
    // A menu's hints and empty line sit on its panel. On an active row,
    // the state-fill test below covers them.
    { fg: "muted", bg: "panel", min: 4.5 },
    { fg: "ink", bg: "panel", min: 4.5 },
    { fg: "ink", bg: "panel2", min: 4.5 },
    // Olive is text (an agent's name) on every surface a chat or history
    // row sits on.
    { fg: "agent", bg: "bg", min: 4.5 },
    { fg: "agent", bg: "panel", min: 4.5 },
    { fg: "agent", bg: "panel2", min: 4.5 },
    ...(["success", "warning", "danger"] as const).flatMap((fg) =>
      SURFACES.map((bg) => ({ fg, bg, min: 4.5 })),
    ),
    // subtle carries words people read (timestamps, folder names, counts,
    // section headers), so it is AA on every surface it sits on.
    { fg: "subtle", bg: "bg", min: 4.5 },
    { fg: "subtle", bg: "panel", min: 4.5 },
    { fg: "subtle", bg: "panel2", min: 4.5 },
    // A disabled primary or danger confirm: a subtle label on the line fill.
    // Disabled controls are exempt from AA.
    { fg: "subtle", bg: "line", min: 3.0 },
    // The find-match mark is an OPAQUE chip that must pop on every surface a
    // result row renders on: paper, the side panel and inset surfaces.
    // 3:1 is the graphical-object bar.
    { fg: "match", bg: "bg", min: 3.0 },
    { fg: "match", bg: "panel", min: 3.0 },
    { fg: "match", bg: "panel2", min: 3.0 },
    // A link is body text in the accent, on paper and in chat's panel.
    { fg: "accent", bg: "bg", min: 4.5 },
    { fg: "accent", bg: "panel", min: 4.5 },
    // Paper-colored text sits ON the mark, at AA like any other text.
    { fg: "bg", bg: "match", min: 4.5 },
    // A primary button's label uses the paper color. The danger confirm has
    // its own pair, below.
    { fg: "bg", bg: "accent", min: 4.5 },
  ];

  for (const mode of ["light", "dark"] as const) {
    it(`${mode} token pairs clear their thresholds`, () => {
      for (const pair of PAIRS) {
        const ratio = contrast(palette[mode][pair.fg], palette[mode][pair.bg]);
        expect(
          ratio,
          `${pair.fg} on ${pair.bg} (${mode}) = ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(pair.min);
      }
    });

    it(`${mode} state fills keep row text and find matches readable`, () => {
      for (const state of ["hover", "selected"] as const) {
        const amount = inkAlpha(palette[mode][state], state);
        for (const surface of SURFACES) {
          const fill = mix(palette[mode].ink, palette[mode][surface], amount);
          for (const fg of ["ink", "muted"] as const) {
            expect(
              contrast(palette[mode][fg], fill),
              `${fg} on ${state}/${surface} (${mode})`,
            ).toBeGreaterThanOrEqual(4.5);
          }
          // The opaque match chip keeps the 3:1 graphical floor on the full
          // fill, the only fill rows use (see the attenuation scan below).
          expect(
            contrast(palette[mode].match, fill),
            `match on ${state}/${surface} (${mode})`,
          ).toBeGreaterThanOrEqual(3);
        }
      }
    });

    it(`${mode} identity hues read as text on paper and on their tint`, () => {
      for (const hue of IDENTITY_HUES) {
        const fg = identityHues[mode][hue];
        const surfaces = ["bg", "panel", "panel2"] as const;
        for (const surface of surfaces) {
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
