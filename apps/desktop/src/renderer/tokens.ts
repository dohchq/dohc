import type { IdentityHue } from "@dohc/workspace-contracts/agent-hues";

// Keep desktop colors in sync with styles.css for first paint and native windows.
export interface ThemeTokens {
  bg: string;
  panel: string;
  panel2: string;
  line: string;
  ink: string;
  hover: string;
  selected: string;
  scrim: string;
  muted: string;
  subtle: string;
  accent: string;
  focus: string;
  agent: string;
  match: string;
  success: string;
  warning: string;
  danger: string;
  dangerFill: string;
  onDanger: string;
  dangerTint: string;
  selection: string;
  pressMix: string;
  dangerPress: string;
}

export const sharedPalette: Record<"light" | "dark", ThemeTokens> = {
  light: {
    // Warm paper: document surface stays lightest, sidebar/panels step down
    // toward the line color so borders read without shouting.
    bg: "#faf9f5",
    panel: "#f3f1ea",
    panel2: "#ebe8e0",
    line: "#e4e1d8",
    ink: "#1c1b18",
    // State fills are ink alpha so one value serves both themes: 5% hover,
    // 14% selected, far enough apart to tell a hovered row from the
    // selection (see the contrast test).
    hover: "color-mix(in srgb, var(--dohc-ink) 5%, transparent)",
    selected: "color-mix(in srgb, var(--dohc-ink) 14%, transparent)",
    scrim: "rgba(28, 27, 24, 0.32)",
    muted: "#55524a",
    // Quiet text people still read (timestamps, folder names) must clear
    // 4.5:1 on every surface it sits on, panel-2 included, in both modes
    // (see the contrast test).
    subtle: "#6c685d",
    // Green-graphite (the brand accent): keyboard focus, primary buttons.
    accent: "#2d342e",
    // The keyboard focus halo: the accent at the alpha that keeps it 3:1 on
    // every surface and state fill (see the contrast test).
    focus: "color-mix(in srgb, var(--dohc-accent) 60%, transparent)",
    // Olive, the default agent color: AA as text on bg, panel and panel-2.
    agent: "#666d2e",
    // Find-match highlight (search panel <mark>, pressed search toggles):
    // the editor's selection-blue family, tuned so the OPAQUE mark clears
    // 3:1 against every surface and the 14% selected-row fill, with paper
    // (bg) text on it at AA — see the contrast test below. The graphite
    // accent stays the only structural accent; this token means exactly
    // one thing: "your match".
    match: "#326fce",
    success: "#38684e",
    // AA as text on panel-2, where strips sit (see the contrast test).
    warning: "#855f1e",
    // AA as text on a menu row's 14% fill, its tightest surface (see the
    // contrast test).
    danger: "#9d3c28",
    dangerFill: "#9d3c28",
    onDanger: "#faf9f5",
    // The tile behind a danger confirmation's glyph, and nothing else.
    dangerTint: "#eadcd3",
    selection: "rgba(58, 126, 233, 0.22)",
    pressMix: "#000000",
    dangerPress: "#853322",
  },
  dark: {
    // Warm charcoal, never pure black. The ladder climbs away from the
    // paper the same way light descends from it: bg is the darkest, chrome
    // (panel) one step up, insets (panel-2) two steps up.
    bg: "#131211",
    panel: "#181715",
    panel2: "#201f1c",
    line: "#2a2925",
    ink: "#f6f4ee",
    hover: "color-mix(in srgb, var(--dohc-ink) 5%, transparent)",
    selected: "color-mix(in srgb, var(--dohc-ink) 14%, transparent)",
    // A dark page needs more dim than a paper one for the page behind a
    // dialog to recede.
    scrim: "rgba(10, 9, 8, 0.56)",
    muted: "#aba79b",
    subtle: "#89867a",
    accent: "#d7d0c0",
    focus: "color-mix(in srgb, var(--dohc-accent) 50%, transparent)",
    agent: "#c0c585",
    // Dark variant: 3:1+ vs every surface and the 14% selected-row fill,
    // with paper (bg) text on it at AA.
    match: "#4382fa",
    success: "#82c29b",
    warning: "#d9a94e",
    danger: "#e1866c",
    // Danger text needs the light red on the panel, but a fill that light
    // reads soft with a dark label. The fill is deeper, under an ink label.
    dangerFill: "#b04530",
    onDanger: "#f6f4ee",
    dangerTint: "#30241f",
    selection: "rgba(102, 148, 245, 0.30)",
    pressMix: "#ffffff",
    dangerPress: "#bd4a34",
  },
};

// Desktop uses neutral surfaces. The phone, published apps and exports keep
// the shared palette, independent of the desktop window around them.
export const palette = {
  light: {
    ...sharedPalette.light,
    bg: "#ffffff",
    panel: "#f6f6f7",
    panel2: "#edeef0",
    line: "#e1e2e5",
    ink: "#212225",
    muted: "#53565c",
    subtle: "#63676f",
    accent: "#2b3036",
    onDanger: "#ffffff",
  },
  dark: {
    ...sharedPalette.dark,
    bg: "#111214",
    panel: "#16171a",
    panel2: "#1e1f22",
    line: "#28292c",
    ink: "#f4f4f5",
    muted: "#a6a8af",
    subtle: "#878991",
    accent: "#d4d5da",
    onDanger: "#f4f4f5",
  },
};
export const CSS_TOKEN_NAMES: Record<keyof ThemeTokens, string> = {
  bg: "--dohc-bg",
  panel: "--dohc-panel",
  panel2: "--dohc-panel-2",
  line: "--dohc-line",
  ink: "--dohc-ink",
  hover: "--dohc-hover",
  selected: "--dohc-selected",
  scrim: "--dohc-scrim",
  muted: "--dohc-muted",
  subtle: "--dohc-subtle",
  accent: "--dohc-accent",
  focus: "--dohc-focus",
  agent: "--dohc-agent",
  match: "--dohc-match",
  success: "--dohc-success",
  warning: "--dohc-warning",
  danger: "--dohc-danger",
  dangerFill: "--dohc-danger-fill",
  onDanger: "--dohc-on-danger",
  dangerTint: "--dohc-danger-tint",
  selection: "--dohc-selection",
  pressMix: "--dohc-press-mix",
  dangerPress: "--dohc-danger-press",
};

export const identityHues: Record<"light" | "dark", Record<IdentityHue, string>> = {
  light: {
    rust: "#88412c",
    amber: "#705012",
    teal: "#22645a",
    blue: "#285884",
    indigo: "#4c528f",
    plum: "#764580",
    rose: "#8e3f5a",
  },
  dark: {
    rust: "#dc9378",
    amber: "#d9b05a",
    teal: "#82c9bb",
    blue: "#8fb8e2",
    indigo: "#a7abee",
    plum: "#d09fd9",
    rose: "#e39bb2",
  },
};

// Stable document colors for canvas marks, including the light-paper image sent to Room.
export const drawingPalette = {
  inks: { Graphite: "#203b39", Pine: "#186752", Blue: "#326eac", Vermilion: "#bf4c34" },
  fills: ["transparent", "#a5d8be", "#ffd27b"],
  paper: "#f2f1ea",
  outline: "#83887f",
  label: "#505549",
  ink: "#252722",
} as const;

export const fonts = {
  "--font-sans": '"Inter Variable", system-ui, "Segoe UI", sans-serif',
  "--font-mono":
    '"IBM Plex Mono", ui-monospace, "Cascadia Mono", "SFMono-Regular", Menlo, Consolas, monospace',
} as const;

// The custom titlebar strip and the OS titleBarOverlay must agree on height.
export const TITLEBAR_HEIGHT_PX = 40;
