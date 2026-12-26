import type { IdentityHue } from "@dohc/workspace-contracts/agent-hues";

// Keep desktop colors in sync with styles.css for first paint and native windows.
export interface ThemeTokens {
  bg: string;
  panel: string;
  panel2: string;
  line: string;
  ink: string;
  muted: string;
  subtle: string;
  accent: string;
  agent: string;
  match: string;
  success: string;
  warning: string;
  danger: string;
}

export const palette: Record<"light" | "dark", ThemeTokens> = {
  light: {
    bg: "#ffffff",
    panel: "#f6f6f7",
    panel2: "#edeef0",
    line: "#e1e2e5",
    ink: "#212225",
    muted: "#53565c",
    subtle: "#63676f",
    accent: "#2b3036",
    agent: "#666d2e",
    match: "#326fce",
    success: "#38684e",
    warning: "#855f1e",
    danger: "#9d3c28",
  },
  dark: {
    bg: "#111214",
    panel: "#16171a",
    panel2: "#1e1f22",
    line: "#28292c",
    ink: "#f4f4f5",
    muted: "#a6a8af",
    subtle: "#878991",
    accent: "#d4d5da",
    agent: "#c0c585",
    match: "#4382fa",
    success: "#82c29b",
    warning: "#d9a94e",
    danger: "#e1866c",
  },
};

export const CSS_TOKEN_NAMES: Record<keyof ThemeTokens, string> = {
  bg: "--dohc-bg",
  panel: "--dohc-panel",
  panel2: "--dohc-panel-2",
  line: "--dohc-line",
  ink: "--dohc-ink",
  muted: "--dohc-muted",
  subtle: "--dohc-subtle",
  accent: "--dohc-accent",
  agent: "--dohc-agent",
  match: "--dohc-match",
  success: "--dohc-success",
  warning: "--dohc-warning",
  danger: "--dohc-danger",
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

// Fixed colors for the light-paper picture of canvas marks sent to Room.
export const drawingPalette = {
  paper: "#fbfbf9",
  outline: "#83887f",
  label: "#505549",
} as const;

// The custom titlebar strip and the OS titleBarOverlay must agree on height.
export const TITLEBAR_HEIGHT_PX = 40;
