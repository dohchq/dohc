import { afterEach, describe, expect, it, vi } from "vitest";
import { contrastRatio, mixHex } from "../../../../desktop/src/renderer/accentColor";
import { identityHues, palette } from "../../../../desktop/src/renderer/tokens";
import {
  GROUP_HUES,
  LINK_STYLE,
  NODE_DIM,
  NODE_TOKEN,
  createGraphRenderer,
  fitCamera,
} from "./GraphCanvas";
import { curvesLinks } from "./graphVisuals";

// The Graph page draws on bg, the side panel on panel.
const SURFACES = ["bg", "panel"] as const;

function lowest(theme: "light" | "dark", colors: readonly string[], alpha: number): number {
  const tokens = palette[theme];
  return Math.min(
    ...SURFACES.flatMap((surface) =>
      colors.map((color) => contrastRatio(mixHex(color, tokens[surface], alpha), tokens[surface])),
    ),
  );
}

describe.each(["light", "dark"] as const)("dimmed Graph nodes in %s", (theme) => {
  const nodeColors = [
    palette[theme][NODE_TOKEN[theme]],
    ...GROUP_HUES.map((hue) => identityHues[theme][hue]),
  ];

  it("keep every node colour at 3:1, and dim no further than that needs", () => {
    expect(lowest(theme, nodeColors, NODE_DIM[theme])).toBeGreaterThanOrEqual(3);
    expect(lowest(theme, nodeColors, NODE_DIM[theme] - 0.02)).toBeLessThan(3);
  });
});

describe("fitting the Graph to its view", () => {
  it("leaves a 16 px margin on the side that limits it, centred", () => {
    // A 300 by 288 panel and a graph 1,000 wide and 500 tall: the width limits it.
    const camera = fitCamera(-500, -250, 500, 250, 300, 288);
    expect(camera.k).toBeCloseTo(0.268);
    expect(-500 * camera.k + camera.tx).toBeCloseTo(16);
    expect(500 * camera.k + camera.tx).toBeCloseTo(284);
    expect(camera.ty).toBe(144);
  });
});

describe("graphVisuals helpers", () => {
  it("stops curving links past 120 data, automation and access links, as the key shows", () => {
    const prose = Array<number>(500).fill(LINK_STYLE.prose);
    expect(curvesLinks([...prose, ...Array<number>(120).fill(LINK_STYLE.automation)])).toBe(true);
    expect(
      curvesLinks([
        ...prose,
        ...Array<number>(120).fill(LINK_STYLE.automation),
        LINK_STYLE.structural,
      ]),
    ).toBe(false);
  });
});

function createMockContext() {
  const calls: { op: string; args: unknown[]; state: Record<string, unknown> }[] = [];
  const state = {
    fillStyle: "",
    strokeStyle: "",
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    lineDashOffset: 0,
    font: "",
    textAlign: "start",
    textBaseline: "alphabetic",
  };
  const stack: (typeof state)[] = [];
  const rec = (op: string) =>
    vi.fn((...args: unknown[]) => {
      calls.push({ op, args, state: { ...state } });
    });
  const ctx = {
    get fillStyle() {
      return state.fillStyle;
    },
    set fillStyle(v: string) {
      state.fillStyle = v;
    },
    get strokeStyle() {
      return state.strokeStyle;
    },
    set strokeStyle(v: string) {
      state.strokeStyle = v;
    },
    get globalAlpha() {
      return state.globalAlpha;
    },
    set globalAlpha(v: number) {
      state.globalAlpha = v;
    },
    get globalCompositeOperation() {
      return state.globalCompositeOperation;
    },
    set globalCompositeOperation(v: string) {
      state.globalCompositeOperation = v;
    },
    get lineWidth() {
      return state.lineWidth;
    },
    set lineWidth(v: number) {
      state.lineWidth = v;
    },
    get lineCap() {
      return state.lineCap;
    },
    set lineCap(v: string) {
      state.lineCap = v;
    },
    get lineJoin() {
      return state.lineJoin;
    },
    set lineJoin(v: string) {
      state.lineJoin = v;
    },
    get lineDashOffset() {
      return state.lineDashOffset;
    },
    set lineDashOffset(v: number) {
      state.lineDashOffset = v;
    },
    get font() {
      return state.font;
    },
    set font(v: string) {
      state.font = v;
    },
    get textAlign() {
      return state.textAlign;
    },
    set textAlign(v: string) {
      state.textAlign = v;
    },
    get textBaseline() {
      return state.textBaseline;
    },
    set textBaseline(v: string) {
      state.textBaseline = v;
    },
    save: vi.fn(() => stack.push({ ...state })),
    restore: vi.fn(() => {
      const top = stack.pop();
      if (top) Object.assign(state, top);
    }),
    setTransform: rec("setTransform"),
    clearRect: rec("clearRect"),
    fillRect: rec("fillRect"),
    beginPath: rec("beginPath"),
    closePath: rec("closePath"),
    moveTo: rec("moveTo"),
    lineTo: rec("lineTo"),
    quadraticCurveTo: rec("quadraticCurveTo"),
    arc: rec("arc"),
    roundRect: rec("roundRect"),
    stroke: rec("stroke"),
    fill: rec("fill"),
    drawImage: rec("drawImage"),
    setLineDash: rec("setLineDash"),
    measureText: vi.fn((text: string) => ({ width: text.length * 7 })),
    strokeText: rec("strokeText"),
    fillText: rec("fillText"),
    createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls };
}

function setupRendererEnv() {
  let nextHandle = 1;
  let now = performance.now();
  const frames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn((cb: FrameRequestCallback) => {
      const id = nextHandle++;
      frames.set(id, cb);
      return id;
    }),
  );
  vi.stubGlobal(
    "cancelAnimationFrame",
    vi.fn((id: number) => frames.delete(id)),
  );
  vi.stubGlobal("window", {
    devicePixelRatio: 1,
    matchMedia: vi.fn(() => ({ matches: false })),
  });
  vi.stubGlobal("getComputedStyle", () => ({
    getPropertyValue: (name: string) => {
      const map: Record<string, string> = {
        "--dohc-bg": palette.dark.bg,
        "--dohc-panel": palette.dark.panel,
        "--dohc-ink": palette.dark.ink,
        "--dohc-muted": palette.dark.muted,
        "--dohc-subtle": palette.dark.subtle,
        "--dohc-match": palette.dark.match,
        "--dohc-warning": palette.dark.warning,
        "--dohc-line": palette.dark.line,
        "--font-sans": "sans-serif",
      };
      for (const hue of GROUP_HUES) map[`--dohc-hue-${hue}`] = identityHues.dark[hue];
      return map[name] ?? "";
    },
  }));
  const makeCanvas = () => {
    const mock = createMockContext();
    const listeners = new Map<string, (event: unknown) => void>();
    const el = {
      width: 400,
      height: 300,
      dataset: {} as Record<string, string>,
      style: { cursor: "" },
      getContext: () => mock.ctx,
      closest: () => ({ dataset: { theme: "dark" } }),
      addEventListener: vi.fn((type: string, cb: (event: unknown) => void) =>
        listeners.set(type, cb),
      ),
      removeEventListener: vi.fn((type: string) => listeners.delete(type)),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300 }),
    };
    return {
      canvas: el as unknown as HTMLCanvasElement,
      calls: mock.calls,
      fire: (type: string, event: unknown) => listeners.get(type)?.(event),
    };
  };
  vi.stubGlobal("document", {
    documentElement: { dataset: { theme: "dark" } },
    createElement: () => makeCanvas().canvas,
  });
  const drain = (limit = 200) => {
    let steps = 0;
    while (frames.size > 0 && steps < limit) {
      const [id, cb] = frames.entries().next().value as [number, FrameRequestCallback];
      frames.delete(id);
      now += 16;
      cb(now);
      steps++;
    }
    return steps;
  };
  return { makeCanvas, drain, pending: () => frames.size };
}

describe("createGraphRenderer visual behaviours", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("zooms around two fingers, keeping what is under them there, and opens nothing", () => {
    const env = setupRendererEnv();
    const { canvas, calls, fire } = env.makeCanvas();
    const open = vi.fn();
    const renderer = createGraphRenderer(canvas, "bg", { open, settled: vi.fn() });
    renderer.resize(400, 300);
    renderer.setModel({
      nodes: [
        { path: "a.md", title: "A", kind: "Page", shape: "circle", degree: 1 },
        { path: "b.md", title: "B", kind: "Page", shape: "circle", degree: 1 },
      ],
      links: [[0, 1, LINK_STYLE.prose]],
    });
    // The active node's ring marks where a node is drawn.
    const centre = (index: number) => {
      calls.length = 0;
      renderer.setActive(index);
      env.drain();
      const ring = calls.findLast(
        (c) =>
          c.op === "arc" && c.state.strokeStyle === palette.dark.ink && c.state.lineWidth === 1.5,
      );
      return { x: ring!.args[0] as number, y: ring!.args[1] as number };
    };
    env.drain();
    const b = centre(1);
    const a = centre(0);
    const touch = (type: string, pointerId: number, x: number, y: number) =>
      fire(type, { button: 0, pointerId, pointerType: "touch", clientX: x, clientY: y });

    // One finger rests on A, as a tap would start; the other spreads to three times the gap.
    touch("pointerdown", 1, a.x, a.y);
    touch("pointerdown", 2, a.x + 40, a.y);
    touch("pointermove", 2, a.x + 120, a.y);
    touch("pointerup", 2, a.x + 120, a.y);
    touch("pointerup", 1, a.x, a.y);

    expect(open).not.toHaveBeenCalled();
    const zoomedA = centre(0);
    expect(zoomedA.x).toBeCloseTo(a.x);
    expect(zoomedA.y).toBeCloseTo(a.y);
    const zoomedB = centre(1);
    expect(zoomedB.x - a.x).toBeCloseTo((b.x - a.x) * 3);
    expect(zoomedB.y - a.y).toBeCloseTo((b.y - a.y) * 3);
    renderer.destroy();
  });
});
