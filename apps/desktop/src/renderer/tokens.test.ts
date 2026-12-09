import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { IDENTITY_HUES } from "@dohc/workspace-contracts/agent-hues";
import { CSS_TOKEN_NAMES, fonts, identityHues, palette, type ThemeTokens } from "./tokens";
import { contrastRatio as contrast, luminance, mixHex as mix, readableAccent } from "./accentColor";
import { EASE, MOTION } from "./reducedMotion";
import { MENU_FRAME } from "./ui/Menu";

import {
  agentTextClass,
  presentationColor,
  presentationClasses,
} from "./workbench/actorPresentation";

const SURFACES = ["bg", "panel", "panel2"] as const;

function inkAlpha(token: string, name: string): number {
  const alpha = /^color-mix\(in srgb, var\(--dohc-ink\) (\d+)%, transparent\)$/.exec(token);
  expect(alpha, name).not.toBeNull();
  return Number(alpha![1]) / 100;
}

describe("the surface ladder", () => {
  // Paper is one end of the ladder in both themes: chrome (panel) is one
  // step away from it and insets (panel-2) two. Dark once had panel on the
  // far side of panel-2, so a titlebar read lighter than the rail beside it.
  it("steps away from paper in the same order in both themes", () => {
    const light = SURFACES.map((surface) => luminance(palette.light[surface]));
    const dark = SURFACES.map((surface) => luminance(palette.dark[surface]));
    expect(light[0]).toBeGreaterThan(light[1]!);
    expect(light[1]).toBeGreaterThan(light[2]!);
    expect(dark[0]).toBeLessThan(dark[1]!);
    expect(dark[1]).toBeLessThan(dark[2]!);
  });

  it("keeps every step visible", () => {
    for (const mode of ["light", "dark"] as const) {
      expect(
        contrast(palette[mode].bg, palette[mode].panel),
        `bg/panel (${mode})`,
      ).toBeGreaterThanOrEqual(1.04);
      expect(
        contrast(palette[mode].panel, palette[mode].panel2),
        `panel/panel-2 (${mode})`,
      ).toBeGreaterThanOrEqual(1.04);
    }
  });
});

describe("state fills", () => {
  it("are 5% hover and 14% selected in both themes, and a warm scrim", () => {
    for (const mode of ["light", "dark"] as const) {
      expect(inkAlpha(palette[mode].hover, "hover")).toBe(0.05);
      expect(inkAlpha(palette[mode].selected, "selected")).toBe(0.14);
    }
    expect(palette.light.scrim).toBe("rgba(28, 27, 24, 0.32)");
    expect(palette.dark.scrim).toBe("rgba(10, 9, 8, 0.56)");
  });

  it("tell a hovered row from a selected one on every surface", () => {
    for (const mode of ["light", "dark"] as const) {
      for (const surface of SURFACES) {
        const hover = mix(
          palette[mode].ink,
          palette[mode][surface],
          inkAlpha(palette[mode].hover, "hover"),
        );
        const selected = mix(
          palette[mode].ink,
          palette[mode][surface],
          inkAlpha(palette[mode].selected, "selected"),
        );
        expect(
          contrast(hover, palette[mode][surface]),
          `hover on ${surface} (${mode})`,
        ).toBeGreaterThanOrEqual(1.09);
        expect(
          contrast(selected, palette[mode][surface]),
          `selected on ${surface} (${mode})`,
        ).toBeGreaterThanOrEqual(1.2);
        expect(
          contrast(selected, hover),
          `selected vs hover on ${surface} (${mode})`,
        ).toBeGreaterThanOrEqual(1.19);
      }
    }
  });
});

describe("keyboard focus marks", () => {
  for (const mode of ["light", "dark"] as const) {
    it(`${mode} halo and row line clear 3:1 on every surface and fill`, () => {
      const tokens = palette[mode];
      const alpha = /^color-mix\(in srgb, var\(--dohc-accent\) (\d+)%, transparent\)$/.exec(
        tokens.focus,
      );
      expect(alpha, "focus").not.toBeNull();
      for (const surface of SURFACES) {
        const unders = [
          ["", tokens[surface]],
          ["hover/", mix(tokens.ink, tokens[surface], inkAlpha(tokens.hover, "hover"))],
          ["selected/", mix(tokens.ink, tokens[surface], inkAlpha(tokens.selected, "selected"))],
        ] as const;
        for (const [fill, under] of unders) {
          const halo = contrast(mix(tokens.accent, under, Number(alpha![1]) / 100), under);
          expect(
            halo,
            `halo on ${fill}${surface} (${mode}) = ${halo.toFixed(2)}:1`,
          ).toBeGreaterThanOrEqual(3);
          const line = contrast(tokens.accent, under);
          expect(
            line,
            `row line on ${fill}${surface} (${mode}) = ${line.toFixed(2)}:1`,
          ).toBeGreaterThanOrEqual(3);
        }
      }
    });
  }
});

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
    // subtle is decorative (kbd hints, timestamps): 3.0 is the bar — on
    // every surface it actually sits on, not just bg (count pills and
    // section headers render text-subtle on panel-2).
    { fg: "subtle", bg: "bg", min: 3.0 },
    { fg: "subtle", bg: "panel", min: 3.0 },
    { fg: "subtle", bg: "panel2", min: 3.0 },
    // A disabled primary or danger confirm: a subtle label on the line fill.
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

    it(`${mode} text on the find match tint is AA`, () => {
      for (const surface of SURFACES) {
        const tint = mix(palette[mode].match, palette[mode][surface], 0.22);
        expect(
          contrast(palette[mode].ink, tint),
          `ink on find match/${surface} (${mode})`,
        ).toBeGreaterThanOrEqual(4.5);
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

    it(`${mode} a status fill on paper keeps its words at AA (ui/recipes.tsx)`, () => {
      for (const tone of ["success", "warning", "danger", "agent"] as const) {
        const fill = mix(palette[mode][tone], palette[mode].bg, 0.08);
        const ratio = contrast(palette[mode][tone], fill);
        expect(ratio, `${tone} on its fill (${mode})`).toBeGreaterThanOrEqual(4.5);
      }
    });

    // Subtle text misses AA on the selected fill, so inside it subtle shows
    // in muted (the bg-selected utility in styles.css).
    it(`${mode} subtle text on the selected fill shows in muted at AA`, () => {
      const amount = inkAlpha(palette[mode].selected, "selected");
      for (const surface of SURFACES) {
        const ratio = contrast(
          palette[mode].muted,
          mix(palette[mode].ink, palette[mode][surface], amount),
        );
        expect(
          ratio,
          `muted on selected/${surface} (${mode}) = ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    });

    it(`${mode} danger text is AA on every menu row fill`, () => {
      expect(MENU_FRAME.split(" ")).toContain("bg-panel");
      for (const [fill, amount] of [
        ["rest", 0],
        ["hover", inkAlpha(palette[mode].hover, "hover")],
        ["selected", inkAlpha(palette[mode].selected, "selected")],
      ] as const) {
        const ratio = contrast(
          palette[mode].danger,
          mix(palette[mode].ink, palette[mode].panel, amount),
        );
        expect(
          ratio,
          `danger on ${fill}/panel (${mode}) = ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5);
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

// A danger confirm sits on a dialog's panel. Its label is text, and hover
// fades the whole button to 90% over the panel. The fill is the control's
// shape, a graphical object, and so is the keyboard halo around it.
describe("the danger confirm", () => {
  const HOVER = 0.9;
  for (const mode of ["light", "dark"] as const) {
    it(`${mode} label, fill and halo clear their thresholds`, () => {
      const t = palette[mode];
      const label = contrast(t.onDanger, t.dangerFill);
      expect(
        label,
        `on-danger on danger-fill (${mode}) = ${label.toFixed(2)}:1`,
      ).toBeGreaterThanOrEqual(4.5);
      const hover = contrast(mix(t.onDanger, t.panel, HOVER), mix(t.dangerFill, t.panel, HOVER));
      expect(hover, `hovered label (${mode}) = ${hover.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      const fill = contrast(t.dangerFill, t.panel);
      expect(fill, `danger-fill on panel (${mode}) = ${fill.toFixed(2)}:1`).toBeGreaterThanOrEqual(
        3,
      );
      const alpha = /^color-mix\(in srgb, var\(--dohc-accent\) (\d+)%, transparent\)$/.exec(
        t.focus,
      );
      expect(alpha, "focus").not.toBeNull();
      const halo = contrast(mix(t.accent, t.panel, Number(alpha![1]) / 100), t.panel);
      expect(halo, `halo on panel (${mode}) = ${halo.toFixed(2)}:1`).toBeGreaterThanOrEqual(3);
    });
    it(`${mode} glyph clears 3:1 on its tile`, () => {
      const t = palette[mode];
      const glyph = contrast(t.danger, t.dangerTint);
      expect(
        glyph,
        `danger on danger-tint (${mode}) = ${glyph.toFixed(2)}:1`,
      ).toBeGreaterThanOrEqual(3);
    });
  }
});

// Hover moves a filled button 10% toward its surface; press moves it away,
// opaque, far enough to tell from hover and from rest, with its label still
// at AA.
describe("pressed fills", () => {
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
  const HOVER = 0.9;
  const share =
    /--color-accent-press: color-mix\(in srgb, var\(--dohc-accent\) (\d+)%, var\(--dohc-press-mix\)\);/.exec(
      css,
    );
  const ACCENT = Number(share?.[1]) / 100;
  const pressed = (
    mode: "light" | "dark",
    name: string,
    fill: string,
    press: string,
    label: string,
  ) => {
    const t = palette[mode];
    expect(contrast(label, press), `label on ${name} pressed (${mode})`).toBeGreaterThanOrEqual(
      4.5,
    );
    expect(contrast(press, fill), `${name} pressed vs rest (${mode})`).toBeGreaterThanOrEqual(1.1);
    for (const surface of SURFACES) {
      expect(
        contrast(press, t[surface]),
        `${name} pressed on ${surface} (${mode})`,
      ).toBeGreaterThanOrEqual(3);
      expect(
        contrast(press, mix(fill, t[surface], HOVER)),
        `${name} pressed vs hovered on ${surface} (${mode})`,
      ).toBeGreaterThanOrEqual(1.2);
    }
  };

  it("mixes 75% of the accent with the press color", () => {
    expect(ACCENT).toBe(0.75);
  });
  for (const mode of ["light", "dark"] as const) {
    it(`${mode} accent, default and every identity hue, presses clear of hover`, () => {
      const t = palette[mode];
      const accents = [
        ["default", t.accent],
        ...IDENTITY_HUES.map((hue) => [hue, readableAccent(identityHues[mode][hue], mode)]),
      ] as const;
      for (const [name, accent] of accents) {
        pressed(mode, name, accent, mix(accent, t.pressMix, ACCENT), t.bg);
      }
    });
    it(`${mode} danger presses clear of hover`, () => {
      const t = palette[mode];
      pressed(mode, "danger", t.dangerFill, t.dangerPress, t.onDanger);
    });
  }
});

// styles.css carries the same values as a static stylesheet so first paint
// never waits on JS. This is the guard that keeps the two files identical.
describe("styles.css mirrors tokens.ts", () => {
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
  const block = (selector: string) => {
    const start = css.indexOf(`${selector} {`);
    return css.slice(start, css.indexOf("}", start));
  };
  const blocks = { light: block(":root"), dark: block("[data-theme='dark']") };

  for (const mode of ["light", "dark"] as const) {
    it(`${mode} values match`, () => {
      const expected = [
        ...Object.entries(CSS_TOKEN_NAMES).map(
          ([key, name]) => [name, palette[mode][key as keyof ThemeTokens]] as const,
        ),
        ...IDENTITY_HUES.map((hue) => [`--dohc-hue-${hue}`, identityHues[mode][hue]] as const),
      ];
      for (const [name, value] of expected) {
        expect(blocks[mode], name).toContain(`${name}: ${value};`);
      }
    });
  }

  it("motion tokens match the ones scripts animate with", () => {
    for (const [name, ms] of Object.entries(MOTION)) {
      expect(blocks.light).toContain(`--dohc-duration-${name}: ${ms}ms;`);
    }
    for (const [name, curve] of Object.entries(EASE)) {
      expect(blocks.light).toContain(`--dohc-ease-${name}: ${curve};`);
    }
  });

  it("spells interface timing only through the motion tokens, beside named lengths", () => {
    const rules = css.replace(/\/\*[\s\S]*?\*\//g, "");
    const beziers = (text: string) =>
      [...text.matchAll(/cubic-bezier\(([^)]*)\)/g)].map(([, args]) =>
        args.split(",").map(Number).join(),
      );
    for (const [curve] of Object.values(EASE).map(beziers))
      expect(beziers(rules).filter((other) => other === curve)).toHaveLength(1);
    const timed = (text: string) =>
      /(?<![\w.-])(?=[\d.]*[1-9])[\d.]+m?s\b|(?<![\w-])(?:ease(?:-in|-out|-in-out)?|linear|cubic-bezier|steps)\b(?![\w-])/.test(
        text.replace(/var\(--dohc-[\w-]+\)/g, ""),
      );
    const declarations = [
      ...rules.matchAll(/(?<![\w-])(?:transition|animation)(?:-[a-z-]+)?\s*:[^;{}]+/g),
    ].map(([text]) => text.replace(/\s+/g, " ").trim());
    const applied = [
      ...rules.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, '""').matchAll(/@apply\s[^;{}]+/g),
    ].map(([text]) => text);
    expect(
      applied.filter((text) =>
        /(?<![\w-])(?:(?:duration|delay)-(?!\(|0\b)|ease-(?!\(|settle\b))/.test(text),
      ),
    ).toEqual([]);
    expect(declarations.filter(timed)).toEqual([
      "animation: dohc-target-flash 900ms ease-out",
      "animation-duration: 0.001ms !important",
      "animation-duration: 0.001ms !important",
      // The lite tier ends motion as reduced motion does.
      "animation-duration: 0.001ms !important",
      "animation: dohc-island-drift 8s ease-in-out forwards",
      "animation: dohc-arrive 450ms linear -150ms",
      "animation: dohc-arrive 200ms var(--dohc-ease-exit) reverse forwards",
      "animation: dohc-reveal-if-slow var(--dohc-duration-enter) var(--dohc-ease-settle) 150ms backwards",
      "animation: dohc-progress-slide 1.2s cubic-bezier(0.4, 0, 0.2, 1) infinite",
      "animation-duration: 60ms !important",
      "animation-duration: 60ms !important",
      "animation: dohc-gapcursor-blink 1.1s steps(2, start) infinite",
      "animation: dohc-working-dot 1.2s ease-in-out infinite",
      "animation-delay: 0.2s",
      "animation-delay: 0.4s",
    ]);
  });

  it("a dark raised frame's edge stands out from the plain line", () => {
    const t = palette.dark;
    const edge = /--dohc-raised-line: ([^;]+);/.exec(blocks.dark)?.[1] ?? "";
    const raised = mix(t.ink, t.panel, inkAlpha(edge, "raised-line"));
    expect(contrast(raised, t.panel)).toBeGreaterThan(contrast(t.line, t.panel) + 0.2);
    expect(blocks.light).toContain("--dohc-raised-line: var(--dohc-line);");
  });

  it("state utilities map to their semantic tokens", () => {
    for (const state of ["hover", "selected", "scrim"] as const) {
      expect(block("@theme inline")).toContain(`--color-${state}: var(--dohc-${state});`);
    }
  });

  it("the selected fill shows subtle text in muted", () => {
    const rule = block("@utility bg-selected");
    expect(rule).toContain("background-color: var(--dohc-selected);");
    expect(rule).toContain("--dohc-subtle: var(--dohc-muted);");
  });

  it("type stacks match", () => {
    for (const [name, value] of Object.entries(fonts)) {
      expect(blocks.light, name).toContain(`${name}: ${value};`);
    }
  });

  it("native controls follow the app theme and check in the accent", () => {
    expect(blocks.light).toContain("color-scheme: light;");
    expect(blocks.dark).toContain("color-scheme: dark;");
    expect(css).toMatch(/\binput \{\s*accent-color: var\(--dohc-accent\);/);
  });
});

describe("renderer rows use the full state fills", () => {
  it("has no bg-selected/ or bg-hover/ opacity modifier", () => {
    const root = fileURLToPath(new URL(".", import.meta.url));
    const sources = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(
      (name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name),
    );
    expect(sources.length).toBeGreaterThan(100);
    const offenders = sources.filter((name) =>
      /\bbg-(selected|hover)\//.test(readFileSync(join(root, name), "utf8")),
    );
    expect(offenders).toEqual([]);
  });

  // bg-selected shows subtle text in muted. A source that paints a selected
  // fill itself, like Ref's selection-tint gradient, must do the same.
  it("shows subtle text in muted wherever a source paints a selected fill itself", () => {
    const root = fileURLToPath(new URL(".", import.meta.url));
    const painters = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
      .filter((name) =>
        /var\(--(color|dohc)-(selected|selection)\)/.test(readFileSync(join(root, name), "utf8")),
      );
    expect(painters.map((name) => name.replace(/\\/g, "/"))).toContain("ui/Ref.tsx");
    for (const name of painters) {
      expect(readFileSync(join(root, name), "utf8"), name).toContain(
        "[--dohc-subtle:var(--dohc-muted)]",
      );
    }
  });
});

it("marks only find matches in blue", () => {
  const renderer = fileURLToPath(new URL(".", import.meta.url));
  const blue = /--dohc-match|\b(?:bg|text|border|decoration)-match\b|bg-\(--dohc-selection\)/;
  const allowed = new Set(["styles.css", join("workbench", "SearchView.tsx")]);
  const offenders = (readdirSync(renderer, { recursive: true }) as string[]).filter(
    (file) =>
      /\.(tsx?|css)$/.test(file) &&
      !/\.test\.tsx?$/.test(file) &&
      !allowed.has(file) &&
      file !== "tokens.ts" &&
      blue.test(readFileSync(join(renderer, file), "utf8")),
  );
  expect(offenders).toEqual([]);
  const css = readFileSync(join(renderer, "styles.css"), "utf8");
  const otherRules = [...css.matchAll(/([^{}]+)\{[^}]*var\(--dohc-match\)[^}]*\}/g)]
    .map(([, selector]) => selector!.trim())
    .filter((selector) => !selector.includes("@theme") && !selector.includes("find-match"));
  expect(otherRules).toEqual([]);
});

// The light-only document export carries a copy of the palette. The names it
// spells are the tokens.ts keys, so a changed value must land in both. The
// marketing demo's shadow root (apps/site) uses styles.css itself: its build
// also applies the :root tokens to :host.
describe("copies of the palette mirror tokens.ts", () => {
  const keyOf = Object.fromEntries(
    Object.entries(CSS_TOKEN_NAMES).map(([key, name]) => [name, key as keyof ThemeTokens]),
  );
  const declarations = (css: string) =>
    [...css.matchAll(/(--dohc-[a-z0-9-]+): ([^;]+);/g)].map(
      ([, name, value]) => [name!, value!] as const,
    );

  it("the site demo keeps no copy that could drift", () => {
    const css = readFileSync(new URL("../../../site/src/demo.css", import.meta.url), "utf8");
    expect(declarations(css).filter(([name]) => name in keyOf)).toEqual([]);
  });

  const firstBlock = (css: string, from: number) => css.slice(from, css.indexOf("}", from));
  const COPIES = [
    {
      file: "../../../../packages/app-kit/src/tokens.css",
      prefix: "--kit-",
      dark: /@media \(prefers-color-scheme: dark\)/,
      own: [
        "panel",
        "panel-2",
        "line",
        "subtle",
        "focus",
        "success",
        "warning",
        "danger",
        "danger-fill",
      ],
      shared: ["bg", "ink", "muted", "accent", "scrim", "on-danger"],
      lightOnly: ["hover", "selected"],
    },
    {
      file: "../../../../services/share-web/viewer/src/styles.css",
      prefix: "--viewer-",
      dark: /@media \(prefers-color-scheme: dark\)/,
      own: ["subtle"],
      shared: [
        "panel",
        "panel-2",
        "selected",
        "hover",
        "line",
        "ink",
        "muted",
        "accent",
        "agent",
        "warning",
        "danger",
        "danger-tint",
        "danger-fill",
        "on-danger",
        "scrim",
      ],
      aliases: ["--viewer-link: var(--viewer-accent);"],
    },
    {
      file: "../../../site/styles.css",
      prefix: "--",
      dark: /\[data-theme='dark'\] \{/,
      own: ["bg", "panel", "panel-2", "line", "ink", "muted", "subtle"],
      shared: ["accent"],
    },
    {
      file: "../workspaces/datasetFormStyles.ts",
      prefix: "--",
      dark: /@media \(prefers-color-scheme: dark\)/,
      own: [],
      shared: ["bg", "panel", "ink", "muted", "line", "accent", "danger"],
    },
  ];

  for (const copy of COPIES) {
    it(copy.file.replace(/^(\.\.\/)+/, ""), () => {
      const css = readFileSync(new URL(copy.file, import.meta.url), "utf8");
      const darkAt = css.search(copy.dark);
      expect(darkAt).toBeGreaterThan(0);
      const checked = { light: [] as string[], dark: [] as string[] };
      const blocks = {
        light: firstBlock(css, css.indexOf(":root")),
        dark: firstBlock(css, darkAt),
      };
      for (const [mode, block] of Object.entries(blocks) as ["light" | "dark", string][]) {
        for (const [, name, value] of block.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)) {
          const role = name!.slice(copy.prefix.length);
          const key = keyOf[`--dohc-${role}`];
          if (!name!.startsWith(copy.prefix) || !key || copy.own.includes(role)) continue;
          expect(
            value!.trim().replaceAll(`var(${copy.prefix}`, "var(--dohc-"),
            `${name} (${mode})`,
          ).toBe(palette[mode][key]);
          checked[mode].push(role);
        }
      }
      expect(checked.light.toSorted()).toEqual(
        [...copy.shared, ...(copy.lightOnly ?? [])].toSorted(),
      );
      expect(checked.dark.toSorted()).toEqual(copy.shared.toSorted());
      for (const alias of copy.aliases ?? []) {
        expect(blocks.light).toContain(alias);
        expect(blocks.dark).toContain(alias);
      }
    });
  }

  // The phone keeps its own subtle; theme.ts says why.
  it("the phone theme", () => {
    const source = readFileSync(new URL("../../../mobile/src/theme.ts", import.meta.url), "utf8");
    const darkAt = source.indexOf("  dark: {");
    expect(darkAt).toBeGreaterThan(0);
    for (const [mode, block] of [
      ["light", source.slice(0, darkAt)],
      ["dark", source.slice(darkAt)],
    ] as const) {
      const desktop: Record<string, string> = { ...palette[mode], ...identityHues[mode] };
      const shared = [...block.matchAll(/^\s+(\w+): "(#[0-9a-f]{6})",$/gm)].filter(
        ([, key]) => key! in desktop && key !== "subtle",
      );
      for (const [, key, value] of shared) expect(value, `${key} (${mode})`).toBe(desktop[key!]);
      expect(shared.map(([, key]) => key)).toEqual([
        ...["bg", "panel", "panel2", "line", "ink", "muted", "accent", "agent"],
        ...["success", "warning", "danger", ...IDENTITY_HUES],
      ]);
    }
  });

  it("the boot page", () => {
    const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
    const darkAt = html.indexOf("prefers-color-scheme: dark");
    for (const [mode, part] of [
      ["light", html.slice(0, darkAt)],
      ["dark", html.slice(darkAt)],
    ] as const) {
      expect(part).toContain(`background: ${palette[mode].bg};`);
      expect(part).toContain(`color: ${palette[mode].ink};`);
    }
  });

  it("the document export", () => {
    const source = readFileSync(new URL("./editor/documentExport.ts", import.meta.url), "utf8");
    const found = [...source.matchAll(/^\s+--([a-z0-9-]+): (#[0-9a-f]{6});$/gm)].map(
      ([, name, value]) => [`--dohc-${name}`, value!] as const,
    );
    expect(found.length).toBeGreaterThan(0);
    for (const [name, value] of found) {
      expect(value, name).toBe(palette.light[keyOf[name]!]);
    }
  });
});

// main.tsx bundles both families through fontsource. A stack whose first name
// is not the one the package's @font-face rules declare fails silently: every
// surface renders in the system fallback and nothing reports it.
describe("the type stacks name the bundled families", () => {
  const require = createRequire(import.meta.url);
  const declaredFamilies = (specifier: string) =>
    new Set(
      [
        ...readFileSync(require.resolve(specifier), "utf8").matchAll(
          /font-family:\s*['"]?([^'";]+)['"]?;/g,
        ),
      ].map((match) => match[1]),
    );
  const firstFamily = (stack: string) => stack.split(",")[0].trim().replace(/^"|"$/g, "");

  for (const [token, specifier] of [
    ["--font-sans", "@fontsource-variable/inter/opsz.css"],
    ["--font-sans", "@fontsource-variable/inter/opsz-italic.css"],
    ["--font-mono", "@fontsource/ibm-plex-mono/400.css"],
  ] as const) {
    it(`${token} is the family ${specifier} declares`, () => {
      expect(declaredFamilies(specifier)).toEqual(new Set([firstFamily(fonts[token])]));
    });
  }
});

it("keeps agent name, glyph and opaque border contrast on every surface in both themes", () => {
  for (const mode of ["light", "dark"] as const) {
    for (const hue of [null, ...IDENTITY_HUES]) {
      const token = { group: "contrast", hue, self: false };
      const color = presentationColor(token, "agent", mode).stroke;
      for (const surface of SURFACES) {
        expect(
          contrast(color, palette[mode][surface]),
          String(hue) + "/" + surface,
        ).toBeGreaterThanOrEqual(4.5);
      }
      expect(agentTextClass(token)).toBe(hue ? "text-hue-" + hue : "text-agent");
      const classes = presentationClasses(token, "agent");
      expect(classes).toContain(hue ? "border-hue-" + hue : "border-agent");
      expect(classes).not.toContain("/50");
    }
  }
});
