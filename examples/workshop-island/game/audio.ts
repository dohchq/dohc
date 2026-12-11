// Workshop Island's sound: the night sea, wind, birds, a pentatonic score in two layers, and every cue.
// Everything is synthesized with WebAudio: oscillators, noise buffers, filters, and envelopes. No samples.
// Before unlock(), and wherever there is no AudioContext (Node, jsdom), every method is a quiet no-op.

import type { Light } from "./progress.ts";
import type { Motion } from "./scene.ts";
import type { Law } from "./types.ts";
import type { Flags, Region } from "./world.ts";

export type Sfx =
  | "step-sand"
  | "step-grass"
  | "step-wood"
  | "step-wet"
  | "pickup"
  | "putdown"
  | "bump"
  | "throw"
  | "splash"
  | "plop"
  | "washup"
  | "burst"
  | "burn"
  | "crack"
  | "douse"
  | "hiss"
  | "gust"
  | "gull-cry"
  | "gull-swoop"
  | "morph"
  | "gate-open"
  | "gate-shut"
  | "lamp-roar"
  | "page-turn"
  | "rise"
  | "bell"
  | "tick"
  | "blip"
  | "purr"
  | "refused"
  | "crossing"
  | "beacon-lit"
  | "beacon-aim"
  | "west-reply"
  | "dawn"
  | "grey-dawn"
  | "parcel"
  | "swim";
export type Voice =
  | "wood"
  | "stone"
  | "metal"
  | "fire"
  | "creature"
  | "food"
  | "paper"
  | "light"
  | "parcel";
export interface Scene {
  readonly light: Light;
  readonly layers: 0 | 1 | 2;
  readonly region: Region;
}
export interface IslandAudio {
  unlock(): void;
  readonly unlocked: boolean;
  muted: boolean;
  setHidden(hidden: boolean): void;
  setScene(scene: Scene): void;
  sfx(name: Sfx, options?: { readonly pan?: number; readonly gain?: number }): void;
  chime(line: number): void;
  voice(voice: Voice): void;
  resolve(): void;
  dispose(): void;
}

// ---------------------------------------------------------------------------------------------------------------
// Word families

const FAMILY: ReadonlyMap<string, Voice> = new Map<string, Voice>([
  ["plank", "wood"],
  ["nest", "wood"],
  ["sticks", "wood"],
  ["tree", "wood"],
  ["stone", "stone"],
  ["shell", "stone"],
  ["key", "metal"],
  ["coin", "metal"],
  ["compass", "metal"],
  ["bell", "metal"],
  ["anchor", "metal"],
  ["fire", "fire"],
  ["embers", "fire"],
  ["lantern", "light"],
  ["lens", "light"],
  ["sun", "light"],
  ["moon", "light"],
  ["cat", "creature"],
  ["crab", "creature"],
  ["fish", "creature"],
  ["visitor", "creature"],
  ["bread", "food"],
  ["map", "paper"],
  ["kite", "paper"],
  ["feather", "paper"],
  ["ash", "paper"],
  ["?", "parcel"],
  ["parcel", "parcel"],
]);

// Built-in words by name; taught words by their strongest flag. A word the island doesn't know arrives with no
// flags and an unfamiliar name, so it sounds like the "?" parcel it is.
export function voiceOf(name: string, flags: Flags): Voice {
  const known = FAMILY.get(name.trim().toLowerCase());
  if (known) return known;
  if (flags.hot) return "fire";
  if (flags.glows) return "light";
  if (flags.tasty) return "food";
  if (flags.shiny) return "metal";
  if (flags.carries || flags.burns) return "wood";
  if (flags.heavy) return "stone";
  if (flags.flies) return "paper";
  if (flags.floats) return "wood";
  return "parcel";
}

// ---------------------------------------------------------------------------------------------------------------
// Small helpers

type Rng = () => number;

function seeded(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = (lo: number, hi: number) => lo + (hi - lo) * Math.random();
const between = (r: Rng, lo: number, hi: number) => lo + (hi - lo) * r();
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const mtof = (midi: number) => 440 * 2 ** ((midi - 69) / 12);

function pick<T>(r: Rng, items: readonly T[]): T {
  return items[Math.floor(r() * items.length) % items.length]!;
}

function weighted<T>(r: Rng, items: readonly (readonly [T, number])[]): T {
  let total = 0;
  for (const [, w] of items) total += w;
  let roll = r() * total;
  for (const [item, w] of items) {
    roll -= w;
    if (roll <= 0) return item;
  }
  return items[items.length - 1]![0];
}

const SILENT = 0.0001;
const VOLUME = 0.6;
const noop = () => {};

// Holds a param at its current value so a new ramp starts from what is audible now.
function hold(param: AudioParam, t: number): void {
  if (typeof param.cancelAndHoldAtTime === "function") {
    param.cancelAndHoldAtTime(t);
  } else {
    const value = param.value;
    param.cancelScheduledValues(t);
    param.setValueAtTime(value, t);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The synth kit: one-shot nodes that clean themselves up when their sources end.

interface ToneOptions {
  readonly type?: OscillatorType;
  readonly f: number;
  readonly to?: number;
  readonly glide?: number;
  readonly a?: number;
  readonly d: number;
  readonly peak: number;
  readonly detune?: number;
}

interface NoiseOptions {
  readonly type: BiquadFilterType;
  readonly f: number;
  readonly to?: number;
  readonly q?: number;
  readonly a?: number;
  readonly d: number;
  readonly peak: number;
  readonly brown?: boolean;
}

class Kit {
  active = 0;

  readonly ctx: AudioContext;
  private readonly white: AudioBuffer;
  private readonly brown: AudioBuffer;

  constructor(ctx: AudioContext, white: AudioBuffer, brown: AudioBuffer) {
    this.ctx = ctx;
    this.white = white;
    this.brown = brown;
  }

  gain(dest: AudioNode | AudioParam, value: number): GainNode {
    const node = this.ctx.createGain();
    node.gain.value = value;
    if (dest instanceof AudioParam) node.connect(dest);
    else node.connect(dest);
    return node;
  }

  filter(dest: AudioNode, type: BiquadFilterType, freq: number, q = 0.7): BiquadFilterNode {
    const node = this.ctx.createBiquadFilter();
    node.type = type;
    node.frequency.value = freq;
    node.Q.value = q;
    node.connect(dest);
    return node;
  }

  panner(dest: AudioNode, value: number): StereoPannerNode | undefined {
    if (typeof this.ctx.createStereoPanner !== "function") return undefined;
    const node = this.ctx.createStereoPanner();
    node.pan.value = clamp(value, -1, 1);
    node.connect(dest);
    return node;
  }

  pan(dest: AudioNode, value: number): AudioNode {
    if (!value) return dest;
    return this.panner(dest, value) ?? dest;
  }

  private track(src: AudioScheduledSourceNode): void {
    this.active += 1;
    src.onended = () => {
      this.active -= 1;
      src.disconnect();
    };
  }

  osc(
    dest: AudioNode | AudioParam,
    type: OscillatorType,
    freq: number,
    start: number,
    stop: number,
  ): OscillatorNode {
    const node = this.ctx.createOscillator();
    node.type = type;
    node.frequency.setValueAtTime(freq, start);
    if (dest instanceof AudioParam) node.connect(dest);
    else node.connect(dest);
    this.track(node);
    node.start(start);
    node.stop(stop);
    return node;
  }

  noise(dest: AudioNode, start: number, stop: number, brown = false): AudioBufferSourceNode {
    const node = this.loop(dest, brown, start);
    node.stop(stop);
    return node;
  }

  loop(dest: AudioNode, brown: boolean, start: number): AudioBufferSourceNode {
    const node = this.ctx.createBufferSource();
    const buffer = brown ? this.brown : this.white;
    node.buffer = buffer;
    node.loop = true;
    node.connect(dest);
    this.track(node);
    node.start(start, Math.random() * (buffer.duration - 0.1));
    return node;
  }

  // An attack-decay envelope: silent, up to peak, then down to silent.
  env(dest: AudioNode, t: number, peak: number, attack: number, decay: number): GainNode {
    const node = this.ctx.createGain();
    // Start silent: a note scheduled a little late must not pass one quantum at the default gain of 1.
    node.gain.value = 0;
    node.gain.setValueAtTime(SILENT, t);
    node.gain.exponentialRampToValueAtTime(Math.max(peak, SILENT * 2), t + attack);
    node.gain.exponentialRampToValueAtTime(SILENT, t + attack + decay);
    node.connect(dest);
    return node;
  }

  tone(dest: AudioNode, t: number, o: ToneOptions): number {
    const a = o.a ?? 0.005;
    const end = t + a + o.d;
    const osc = this.osc(this.env(dest, t, o.peak, a, o.d), o.type ?? "sine", o.f, t, end + 0.02);
    if (o.detune) osc.detune.value = o.detune;
    if (o.to) osc.frequency.exponentialRampToValueAtTime(o.to, t + (o.glide ?? a + o.d));
    return end;
  }

  hiss(dest: AudioNode, t: number, o: NoiseOptions): number {
    const a = o.a ?? 0.005;
    const end = t + a + o.d;
    const filter = this.filter(this.env(dest, t, o.peak, a, o.d), o.type, o.f, o.q ?? 0.7);
    if (o.to) filter.frequency.exponentialRampToValueAtTime(o.to, end);
    this.noise(filter, t, end + 0.02, o.brown ?? false);
    return end;
  }

  // A struck bell: a few partials, the high ones dying first.
  bell(dest: AudioNode, t: number, f: number, peak: number, len: number): number {
    this.tone(dest, t, { f, a: 0.002, d: len, peak });
    this.tone(dest, t, { f: f * 2, a: 0.002, d: len * 0.45, peak: peak * 0.3 });
    this.tone(dest, t, { f: f * 3.01, a: 0.002, d: len * 0.22, peak: peak * 0.12 });
    if (f * 5.43 < 12000) this.tone(dest, t, { f: f * 5.43, a: 0.001, d: 0.08, peak: peak * 0.08 });
    return t + len;
  }

  // A kalimba-ish tine: a round body and a bright click that dies at once.
  pluck(dest: AudioNode, t: number, f: number, peak: number, len: number): void {
    this.tone(dest, t, { f, a: 0.003, d: len, peak });
    this.tone(dest, t, { type: "triangle", f: f * 2, a: 0.002, d: len * 0.3, peak: peak * 0.12 });
    if (f * 4 < 12000) this.tone(dest, t, { f: f * 4, a: 0.001, d: 0.05, peak: peak * 0.22 });
  }
}

// Three seconds of noise, white or brown. Every sample stands on its own or on the one before, so the first
// seconds' worth at a lower rate is the same noise as noise made at that rate.
export function makeNoise(length: number, brown: boolean, random = Math.random): Float32Array {
  const data = new Float32Array(length);
  let last = 0;
  for (let i = 0; i < length; i++) {
    const white = random() * 2 - 1;
    if (brown) {
      last = (last + 0.02 * white) / 1.02;
      data[i] = last * 3.5;
    } else {
      data[i] = white;
    }
  }
  return data;
}

// A warm room: decaying noise that loses its highs as it fades. One channel of the impulse at one sample rate.
function makeRoom(rate: number, random = Math.random): Float32Array {
  const seconds = 2.6;
  const length = Math.floor(rate * seconds);
  const data = new Float32Array(length);
  const predelay = Math.floor(rate * 0.018);
  let smooth = 0;
  for (let i = predelay; i < length; i++) {
    const p = (i - predelay) / (length - predelay);
    const k = 0.25 + 0.7 * p;
    smooth = smooth * k + (random() * 2 - 1) * (1 - k);
    data[i] = smooth * Math.exp(-p * 6) * (1 + p);
  }
  return data;
}

// The samples sound is made from, ready before the first key: noise at the highest common rate, and the room at each
// common rate. Making them needs no AudioContext, so the page makes them while it is idle; unlock() only copies them.
const NOISE_RATE = 48000;
const ROOM_RATES = [48000, 44100] as const;
interface Samples {
  white?: Float32Array;
  brown?: Float32Array;
  readonly rooms: Map<number, readonly [Float32Array, Float32Array]>;
}
const samples: Samples = { rooms: new Map() };
let warming = false;

export function prewarmIslandAudio(): void {
  if (warming) return;
  warming = true;
  const jobs = [
    () => (samples.white ??= makeNoise(NOISE_RATE * 3, false)),
    () => (samples.brown ??= makeNoise(NOISE_RATE * 3, true)),
    ...ROOM_RATES.map((rate) => () => room(rate)),
  ];
  const scope = globalThis as {
    requestIdleCallback?: (run: () => void, options: { timeout: number }) => number;
  };
  const later = (run: () => void) =>
    scope.requestIdleCallback
      ? scope.requestIdleCallback(run, { timeout: 1000 })
      : setTimeout(run, 0);
  const next = () => {
    jobs.shift()?.();
    if (jobs.length) later(next);
  };
  later(next);
}

function room(rate: number): readonly [Float32Array, Float32Array] {
  let found = samples.rooms.get(rate);
  if (!found) {
    found = [makeRoom(rate), makeRoom(rate)];
    samples.rooms.set(rate, found);
  }
  return found;
}

function noiseAt(rate: number, brown: boolean): Float32Array {
  const length = Math.floor(rate * 3);
  if (rate > NOISE_RATE) return makeNoise(length, brown);
  const made = brown
    ? (samples.brown ??= makeNoise(NOISE_RATE * 3, true))
    : (samples.white ??= makeNoise(NOISE_RATE * 3, false));
  return made.subarray(0, length);
}

function bufferOf(ctx: AudioContext, channels: readonly Float32Array[]): AudioBuffer {
  const buffer = ctx.createBuffer(channels.length, channels[0]!.length, ctx.sampleRate);
  channels.forEach((channel, index) =>
    buffer.copyToChannel(channel as Float32Array<ArrayBuffer>, index),
  );
  return buffer;
}

// Linear below 0.7, then a smooth knee that never passes 0.93: the last guard against clipping.
function makeClipCurve(): Float32Array<ArrayBuffer> {
  const n = 2048;
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    const m = Math.abs(x);
    curve[i] = m < 0.7 ? x : Math.sign(x) * (0.7 + 0.3 * Math.tanh((m - 0.7) / 0.3));
  }
  return curve;
}

// ---------------------------------------------------------------------------------------------------------------
// The score: D, wandering between two pentatonic colours.
//
// Before the morning the tonic chord is Dsus4 (D A D G) and the melody uses G major pentatonic (D E G A B): it
// floats and never lands. resolve() and the dawn let the G fall to F#, and the resolved score uses D major
// pentatonic (D E F# A B) over a plain D.

type ChordName = "Isus" | "I" | "IV" | "ii" | "bVII" | "Vsus" | "vi";

interface Chord {
  readonly pad: readonly number[];
  readonly root: number;
}

const CHORDS: Readonly<Record<ChordName, Chord>> = {
  Isus: { pad: [50, 57, 62, 67], root: 38 },
  I: { pad: [50, 57, 64, 66], root: 38 },
  IV: { pad: [55, 59, 62, 69], root: 43 },
  ii: { pad: [52, 59, 62, 67], root: 40 },
  bVII: { pad: [48, 55, 62, 64], root: 36 },
  Vsus: { pad: [45, 52, 57, 62], root: 45 },
  vi: { pad: [47, 54, 57, 62], root: 47 },
};

type Moves = Readonly<Partial<Record<ChordName, readonly (readonly [ChordName, number])[]>>>;

const OPEN_MOVES: Moves = {
  Isus: [
    ["IV", 3],
    ["ii", 2],
    ["bVII", 2],
    ["Vsus", 1],
  ],
  IV: [
    ["Isus", 3],
    ["ii", 2],
    ["Vsus", 2],
  ],
  ii: [
    ["IV", 2],
    ["bVII", 2],
    ["Isus", 2],
  ],
  bVII: [
    ["IV", 2],
    ["Isus", 3],
  ],
  Vsus: [
    ["Isus", 4],
    ["IV", 1],
  ],
};

const RESOLVED_MOVES: Moves = {
  I: [
    ["IV", 3],
    ["vi", 2],
    ["ii", 2],
    ["Vsus", 1],
  ],
  IV: [
    ["I", 3],
    ["vi", 1],
    ["Vsus", 2],
  ],
  vi: [
    ["IV", 2],
    ["ii", 2],
    ["I", 1],
  ],
  ii: [
    ["Vsus", 2],
    ["IV", 2],
  ],
  Vsus: [["I", 4]],
};

const OPEN_STEPS = [0, 2, 5, 7, 9] as const;
const RESOLVED_STEPS = [0, 2, 4, 7, 9] as const;

function ladder(steps: readonly number[], base: number, count: number): number[] {
  return Array.from(
    { length: count },
    (_, i) => base + 12 * Math.floor(i / steps.length) + steps[i % steps.length]!,
  );
}

const OPEN_SCALE = ladder(OPEN_STEPS, 62, 10);
const RESOLVED_SCALE = ladder(RESOLVED_STEPS, 62, 10);

// Rhythm cells for a two-bar phrase, as [eighth-note slot, length in eighths].
const CELLS: readonly (readonly (readonly [number, number])[])[] = [
  [
    [0, 2],
    [2, 2],
    [4, 4],
    [8, 2],
    [10, 2],
    [12, 4],
  ],
  [
    [0, 3],
    [3, 1],
    [4, 4],
    [10, 2],
    [12, 4],
  ],
  [
    [0, 2],
    [2, 1],
    [3, 1],
    [4, 2],
    [6, 2],
    [8, 8],
  ],
  [
    [2, 2],
    [4, 2],
    [6, 6],
    [12, 4],
  ],
  [
    [0, 6],
    [6, 2],
    [8, 8],
  ],
  [
    [0, 1],
    [1, 1],
    [2, 2],
    [4, 4],
    [8, 1],
    [9, 1],
    [10, 2],
    [12, 4],
  ],
  [
    [0, 8],
    [8, 8],
  ],
  [
    [4, 2],
    [6, 2],
    [8, 4],
    [12, 2],
    [14, 2],
  ],
  [
    [0, 4],
    [4, 2],
    [6, 2],
    [8, 6],
  ],
  [
    [0, 2],
    [2, 2],
    [4, 2],
    [6, 2],
    [8, 8],
  ],
];

const STEP_WEIGHTS: readonly (readonly [number, number])[] = [
  [-3, 0.4],
  [-2, 1],
  [-1, 3],
  [0, 0.8],
  [1, 3],
  [2, 1],
  [3, 0.4],
  [4, 0.2],
];

// Arpeggio patterns over the chord's four tones, one bar of eighths; -1 rests.
const ARPS: readonly (readonly number[])[] = [
  [0, 1, 2, 3, 2, 1, 2, 1],
  [0, -1, 2, -1, 3, -1, 2, -1],
  [0, 2, 1, 3, -1, 2, -1, 1],
  [3, 2, 1, 0, -1, -1, 1, 2],
  [0, -1, -1, 2, -1, -1, 3, -1],
  [-1, 1, -1, 2, -1, 1, -1, 3],
];

// Bass patterns: [beat, length in beats, interval above the root].
const BASS: readonly (readonly (readonly [number, number, number])[])[] = [
  [[0, 4, 0]],
  [
    [0, 3, 0],
    [3, 1, 7],
  ],
  [
    [0, 2, 0],
    [2, 2, 0],
  ],
  [
    [0, 2.5, 0],
    [2.5, 1.5, 12],
  ],
];

interface Motif {
  readonly cell: number;
  readonly steps: readonly number[];
}

class Score {
  readonly rng: Rng;
  playing = false;
  nextBar = 0;
  bar = 0;
  chord: ChordName = "Isus";
  chordLeft = 0;
  intensity = 0.4;
  motifs: Motif[] = [];
  question: Motif | undefined;
  index = 4;
  arp = 0;
  bass = 0;
  lift = 0;
  sparse = false;
  resolved = false;
  resolveNext = false;

  constructor(seed: number) {
    this.rng = seeded(seed);
  }

  get scale(): readonly number[] {
    return this.resolved ? RESOLVED_SCALE : OPEN_SCALE;
  }

  get tonic(): ChordName {
    return this.resolved ? "I" : "Isus";
  }

  nextChord(): ChordName {
    const moves = (this.resolved ? RESOLVED_MOVES : OPEN_MOVES)[this.chord];
    let next = moves ? weighted(this.rng, moves) : this.tonic;
    if (next === "Isus" && this.resolveNext) {
      next = "I";
      this.resolveNext = false;
    }
    return next;
  }

  freshMotif(density: number): Motif {
    const r = this.rng;
    const cell = weighted(
      r,
      CELLS.map((c, i) => [i, 1 / (1 + Math.abs(c.length - density))] as const),
    );
    const steps = CELLS[cell]!.map((_, i) => (i === 0 ? 0 : weighted(r, STEP_WEIGHTS)));
    const motif = { cell, steps };
    if (this.motifs.length < 4) this.motifs.push(motif);
    else this.motifs[Math.floor(r() * 4)] = motif;
    return motif;
  }

  vary(motif: Motif): Motif {
    const r = this.rng;
    const steps = [...motif.steps];
    if (steps.length > 1 && r() < 0.6) {
      const i = 1 + Math.floor(r() * (steps.length - 1));
      steps[i] = clamp(steps[i]! + (r() < 0.5 ? -1 : 1), -3, 4);
    }
    return { cell: motif.cell, steps };
  }

  // The answer keeps the question's rhythm and turns its last third around, heading home.
  answer(motif: Motif): Motif {
    const n = motif.steps.length;
    const from = n - Math.ceil(n / 3);
    return {
      cell: motif.cell,
      steps: motif.steps.map((s, i) => (i >= from && i > 0 ? -Math.abs(s || 1) : s)),
    };
  }
}

function nearestTone(scale: readonly number[], index: number, pcs: ReadonlySet<number>): number {
  for (let d = 0; d < scale.length; d++) {
    for (const i of [index - d, index + d]) {
      if (i >= 0 && i < scale.length && pcs.has(scale[i]! % 12)) return i;
    }
  }
  return index;
}

function reflect(index: number, max: number): number {
  let i = index;
  if (i < 0) i = -i;
  if (i > max) i = 2 * max - i;
  return clamp(i, 0, max);
}

// ---------------------------------------------------------------------------------------------------------------
// Scene colour

interface Mix {
  readonly waves: number;
  readonly wind: number;
  readonly windPitch: number;
  readonly chirps: number;
  readonly cut: number;
  readonly warmth: number;
  readonly l1: number;
  readonly l2: number;
  readonly reverb: number;
  readonly bpm: number;
  readonly hollow: boolean;
  readonly crickets: number;
}

function mixOf(scene: Scene): Mix {
  const light = {
    night: {
      waves: 1,
      wind: 0.55,
      chirps: 0,
      crickets: 1,
      cut: 1500,
      warmth: 0.3,
      music: 0.85,
      bpm: 68,
      reverb: 1,
    },
    lit: {
      waves: 0.9,
      wind: 0.45,
      chirps: 0,
      crickets: 0.8,
      cut: 2600,
      warmth: 0.8,
      music: 1,
      bpm: 72,
      reverb: 1,
    },
    grey: {
      waves: 0.45,
      wind: 0.12,
      chirps: 0,
      crickets: 0,
      cut: 800,
      warmth: 0,
      music: 0.6,
      bpm: 60,
      reverb: 1.3,
    },
    morning: {
      waves: 0.8,
      wind: 0.3,
      chirps: 1,
      crickets: 0,
      cut: 5200,
      warmth: 1,
      music: 1,
      bpm: 76,
      reverb: 0.9,
    },
  }[scene.light];
  const region = {
    south: { waves: 1, wind: 1, windPitch: 1, reverb: 1, cut: 1, crickets: 0.6 },
    yard: { waves: 0.6, wind: 0.8, windPitch: 0.9, reverb: 0.55, cut: 0.9, crickets: 1 },
    islet: { waves: 1.05, wind: 1.7, windPitch: 1.3, reverb: 1, cut: 1, crickets: 0.3 },
  }[scene.region];
  const layers = scene.light === "morning" ? 2 : scene.layers;
  return {
    waves: light.waves * region.waves,
    wind: light.wind * region.wind,
    windPitch: region.windPitch * (scene.light === "night" ? 1.1 : 1),
    chirps: light.chirps,
    cut: light.cut * region.cut,
    warmth: light.warmth,
    l1: layers >= 1 ? light.music : 0,
    l2: layers >= 2 ? light.music * 0.9 : 0,
    reverb: light.reverb * region.reverb,
    bpm: light.bpm,
    hollow: scene.light === "grey",
    crickets: light.crickets * region.crickets,
  };
}

const sameScene = (a: Scene | undefined, b: Scene) =>
  a !== undefined && a.light === b.light && a.layers === b.layers && a.region === b.region;

// ---------------------------------------------------------------------------------------------------------------
// Cues

interface Cue {
  readonly k: Kit;
  readonly t: number;
  readonly out: AudioNode;
  readonly scale: readonly number[];
  duck(seconds: number): void;
  resolveScore(): void;
}

function crackles(c: Cue, count: number, from: number, to: number, peak: number): void {
  for (let i = 0; i < count; i++) {
    c.k.hiss(c.out, c.t + rand(from, to), {
      type: "bandpass",
      f: rand(1500, 4200),
      q: 3,
      a: 0.001,
      d: rand(0.008, 0.02),
      peak: peak * rand(0.4, 1),
    });
  }
}

function thud(c: Cue, t: number, f: number, peak: number, d = 0.12): void {
  c.k.tone(c.out, t, { f, to: f * 0.55, a: 0.003, d, peak });
  c.k.hiss(c.out, t, { type: "lowpass", f: 700, a: 0.002, d: d * 0.6, peak: peak * 0.3 });
}

function knock(c: Cue, t: number, f: number, peak: number): void {
  c.k.tone(c.out, t, { f, to: f * 0.88, a: 0.002, d: 0.07, peak });
  c.k.tone(c.out, t, { type: "triangle", f: f * 2.4, a: 0.001, d: 0.03, peak: peak * 0.3 });
  c.k.hiss(c.out, t, { type: "bandpass", f: f * 6, q: 2, a: 0.001, d: 0.015, peak: peak * 0.3 });
}

function splashBody(c: Cue, t: number, peak: number, len: number): void {
  c.k.hiss(c.out, t, { type: "lowpass", f: 4200, to: 800, q: 0.6, a: 0.006, d: len, peak });
  c.k.hiss(c.out, t, { type: "highpass", f: 2600, a: 0.003, d: len * 0.55, peak: peak * 0.35 });
}

function whoosh(
  c: Cue,
  t: number,
  from: number,
  to: number,
  a: number,
  d: number,
  peak: number,
): void {
  c.k.hiss(c.out, t, { type: "bandpass", f: from, to, q: 1.3, a, d, peak });
}

function rustle(c: Cue, t: number, count: number, peak: number): void {
  for (let i = 0; i < count; i++) {
    c.k.hiss(c.out, t + i * rand(0.04, 0.07), {
      type: "bandpass",
      f: rand(2800, 5200),
      q: 0.8,
      a: 0.003,
      d: rand(0.03, 0.06),
      peak: peak * rand(0.6, 1),
    });
  }
}

function question(c: Cue, t: number): void {
  c.k.tone(c.out, t, { type: "triangle", f: mtof(69), a: 0.01, d: 0.12, peak: 0.09 });
  c.k.tone(c.out, t + 0.14, {
    type: "triangle",
    f: mtof(71),
    to: mtof(74),
    glide: 0.16,
    a: 0.01,
    d: 0.22,
    peak: 0.09,
  });
}

// One gull call: a nasal, rough sawtooth that climbs and falls.
function gullCall(c: Cue, t: number, len: number, high: number, peak: number): void {
  const { k } = c;
  const end = t + len;
  const env = k.env(c.out, t, peak, 0.02, len);
  const nasal = k.filter(env, "bandpass", 1500, 2.5);
  const bright = k.filter(env, "bandpass", 3000, 4);
  const voice = k.osc(nasal, "sawtooth", high * 0.78, t, end + 0.05);
  voice.connect(bright);
  voice.frequency.exponentialRampToValueAtTime(high, t + len * 0.22);
  voice.frequency.exponentialRampToValueAtTime(high * 0.55, end);
  const depth = k.gain(voice.frequency, 0);
  depth.gain.value = high * 0.04;
  k.osc(depth, "sine", 36, t, end + 0.05);
}

// The suspension and its release: D A D G holds, then the G falls to F#. Small for a solved beat, large at dawn.
function cadence(c: Cue, big: boolean): void {
  const { k, t } = c;
  const holdFor = big ? 3.2 : 0.55;
  const attack = big ? 2.6 : 0.06;
  const end = t + holdFor + (big ? 4.6 : 1.9);
  const tone = k.filter(c.out, "lowpass", big ? 320 : 1800, 0.5);
  tone.frequency.setValueAtTime(big ? 320 : 1800, t);
  tone.frequency.exponentialRampToValueAtTime(big ? 3400 : 2600, t + holdFor + 0.4);
  const level = k.gain(tone, 0);
  level.gain.setValueAtTime(SILENT, t);
  level.gain.exponentialRampToValueAtTime(1, t + attack);
  level.gain.setValueAtTime(1, t + holdFor + 0.5);
  level.gain.exponentialRampToValueAtTime(SILENT, end);
  const notes = big ? [38, 50, 57, 62, 67, 69] : [50, 57, 62, 67];
  const each = big ? 0.03 : 0.035;
  for (const m of notes) {
    for (const detune of [-7, 7]) {
      const voice = k.osc(k.gain(level, each), "sawtooth", mtof(m), t, end + 0.05);
      voice.detune.value = detune;
      if (m === 67) {
        voice.frequency.setValueAtTime(mtof(67), t + holdFor);
        voice.frequency.exponentialRampToValueAtTime(mtof(66), t + holdFor + 0.35);
      }
    }
  }
  const tops = big ? [74, 78, 81, 86] : [78, 81];
  tops.forEach((m, i) =>
    k.bell(c.out, t + holdFor + 0.08 + i * 0.13, mtof(m), big ? 0.07 : 0.06, big ? 3 : 1.6),
  );
}

const SOUNDS: Readonly<Record<Sfx, (c: Cue) => void>> = {
  "step-sand": (c) => {
    const f = rand(900, 1700);
    c.k.hiss(c.out, c.t, {
      type: "lowpass",
      f,
      to: f * 0.6,
      a: 0.006,
      d: rand(0.05, 0.08),
      peak: rand(0.28, 0.38),
    });
    c.k.hiss(c.out, c.t + 0.022, {
      type: "bandpass",
      f: rand(2200, 3200),
      q: 1,
      a: 0.002,
      d: 0.03,
      peak: 0.07,
    });
  },
  "step-grass": (c) => {
    const f = rand(2800, 4200);
    c.k.hiss(c.out, c.t, { type: "bandpass", f, q: 1.2, a: 0.01, d: 0.06, peak: rand(0.15, 0.21) });
    c.k.hiss(c.out, c.t + rand(0.02, 0.04), {
      type: "bandpass",
      f: f * 0.8,
      q: 1.2,
      a: 0.006,
      d: 0.05,
      peak: 0.11,
    });
  },
  "step-wood": (c) => {
    const f = rand(170, 230);
    c.k.tone(c.out, c.t, { f, to: f * 0.7, a: 0.004, d: 0.09, peak: rand(0.08, 0.11) });
    c.k.tone(c.out, c.t, { type: "triangle", f: f * 2.6, a: 0.001, d: 0.04, peak: 0.035 });
    c.k.hiss(c.out, c.t, { type: "highpass", f: 2200, a: 0.001, d: 0.018, peak: 0.03 });
  },
  "step-wet": (c) => {
    c.k.hiss(c.out, c.t, {
      type: "lowpass",
      f: rand(350, 450),
      to: rand(1200, 1600),
      q: 3,
      a: 0.01,
      d: 0.09,
      peak: 0.3,
    });
    const f = rand(340, 420);
    c.k.tone(c.out, c.t + 0.02, { f, to: f * 2, a: 0.005, d: 0.05, peak: 0.06 });
  },
  pickup: (c) => {
    const lift = rand(-0.6, 0.6);
    c.k.pluck(c.out, c.t, mtof(69 + lift), 0.09, 0.25);
    c.k.pluck(c.out, c.t + 0.06, mtof(74 + lift), 0.08, 0.35);
    c.k.hiss(c.out, c.t, { type: "bandpass", f: 3000, q: 0.8, a: 0.005, d: 0.05, peak: 0.03 });
  },
  putdown: (c) => {
    thud(c, c.t, rand(135, 165), 0.22, 0.12);
    c.k.pluck(c.out, c.t + 0.02, mtof(62 + rand(-0.6, 0.6)), 0.04, 0.2);
  },
  // Walking into something: a soft, low knock.
  bump: (c) => thud(c, c.t, rand(95, 110), 0.14, 0.08),
  throw: (c) => whoosh(c, c.t, 350, 1800, 0.09, 0.22, 0.16),
  // Floating: a bright, wide splash that settles into two little upward bobs.
  splash: (c) => {
    splashBody(c, c.t, 0.3, 0.45);
    for (let i = 0; i < 5; i++) {
      const f = rand(900, 1800);
      c.k.tone(c.out, c.t + rand(0.04, 0.32), { f, to: f * 1.6, a: 0.002, d: 0.04, peak: 0.045 });
    }
    c.k.tone(c.out, c.t + 0.48, { f: 300, to: 540, a: 0.01, d: 0.1, peak: 0.06 });
    c.k.tone(c.out, c.t + 0.74, { f: 320, to: 560, a: 0.01, d: 0.09, peak: 0.035 });
  },
  // Sinking: a dark, tonal plunk falling in pitch, then bubbles going down.
  plop: (c) => {
    c.k.tone(c.out, c.t, { f: 540, to: 140, a: 0.002, d: 0.18, peak: 0.28 });
    c.k.hiss(c.out, c.t, { type: "lowpass", f: 900, to: 300, a: 0.002, d: 0.1, peak: 0.1 });
    c.k.tone(c.out, c.t + 0.08, { f: 120, to: 65, a: 0.02, d: 0.25, peak: 0.12 });
    for (let i = 0; i < 4; i++) {
      const f = 720 - i * 130 + rand(-30, 30);
      c.k.tone(c.out, c.t + 0.2 + i * rand(0.09, 0.13), {
        f,
        to: f * 1.3,
        a: 0.003,
        d: 0.05,
        peak: 0.06 * (1 - i * 0.2),
      });
    }
  },
  washup: (c) => {
    c.k.hiss(c.out, c.t, {
      type: "lowpass",
      f: 250,
      to: 1500,
      a: 0.7,
      d: 0.5,
      peak: 0.26,
      brown: true,
    });
    splashBody(c, c.t + 0.75, 0.24, 0.4);
    c.k.hiss(c.out, c.t + 0.8, { type: "highpass", f: 3500, a: 0.05, d: 0.6, peak: 0.05 });
    thud(c, c.t + 0.98, 140, 0.16, 0.1);
    thud(c, c.t + 1.18, 160, 0.08, 0.08);
  },
  burst: (c) => {
    for (let i = 0; i < 4; i++) {
      c.k.hiss(c.out, c.t + i * 0.018 + rand(0, 0.01), {
        type: "bandpass",
        f: rand(1200, 2600),
        q: 2,
        a: 0.001,
        d: 0.035,
        peak: 0.22,
      });
    }
    c.k.tone(c.out, c.t, { f: 130, to: 45, a: 0.004, d: 0.28, peak: 0.28 });
    for (let i = 0; i < 4; i++) knock(c, c.t + 0.12 + i * rand(0.07, 0.11), rand(250, 420), 0.09);
    splashBody(c, c.t + 0.3, 0.12, 0.35);
  },
  burn: (c) => {
    c.k.hiss(c.out, c.t, {
      type: "lowpass",
      f: 180,
      to: 2400,
      q: 1,
      a: 0.12,
      d: 0.5,
      peak: 0.26,
      brown: true,
    });
    c.k.tone(c.out, c.t, { f: 80, to: 55, a: 0.05, d: 0.4, peak: 0.12 });
    crackles(c, 9, 0.1, 1, 0.14);
  },
  // Dry sticks snapping: two sharp knocks and a short splinter.
  crack: (c) => {
    knock(c, c.t, rand(520, 620), 0.2);
    knock(c, c.t + rand(0.04, 0.06), rand(380, 460), 0.16);
    crackles(c, 5, 0.01, 0.14, 0.12);
    thud(c, c.t + 0.05, 120, 0.1, 0.08);
  },
  douse: (c) => {
    c.k.hiss(c.out, c.t, { type: "highpass", f: 2500, to: 4500, a: 0.02, d: 0.9, peak: 0.12 });
    c.k.hiss(c.out, c.t, { type: "lowpass", f: 1500, to: 400, a: 0.01, d: 0.3, peak: 0.11 });
    crackles(c, 2, 0.05, 0.3, 0.08);
  },
  hiss: (c) => {
    c.k.hiss(c.out, c.t, {
      type: "highpass",
      f: 4000,
      to: 6000,
      q: 0.5,
      a: 0.08,
      d: 1.1,
      peak: 0.09,
    });
    c.k.hiss(c.out, c.t + 0.05, { type: "bandpass", f: 7000, q: 2, a: 0.1, d: 0.7, peak: 0.035 });
  },
  gust: (c) => {
    const { k, t } = c;
    const end = t + 1.7;
    const env = k.env(c.out, t, 0.2, 0.6, 1.1);
    const sweep = k.panner(env, -0.5);
    sweep?.pan.linearRampToValueAtTime(0.5, end);
    const band = k.filter(sweep ?? env, "bandpass", 300, 1.2);
    band.frequency.exponentialRampToValueAtTime(1100, t + 0.6);
    band.frequency.exponentialRampToValueAtTime(420, end);
    k.noise(band, t, end + 0.05);
  },
  // Three calls, "kee-kee-kyowww": the gull is coming.
  "gull-cry": (c) => {
    gullCall(c, c.t, 0.18, 1250, 0.24);
    gullCall(c, c.t + 0.24, 0.18, 1300, 0.24);
    gullCall(c, c.t + 0.5, 0.42, 1150, 0.28);
  },
  "gull-swoop": (c) => {
    const { k, t } = c;
    const end = t + 0.6;
    const env = k.env(c.out, t, 0.22, 0.22, 0.38);
    const sweep = k.panner(env, -0.8);
    sweep?.pan.linearRampToValueAtTime(0.8, end);
    const band = k.filter(sweep ?? env, "bandpass", 500, 2);
    band.frequency.exponentialRampToValueAtTime(2400, t + 0.26);
    band.frequency.exponentialRampToValueAtTime(600, end);
    k.noise(band, t, end + 0.05);
    k.hiss(c.out, t + 0.04, { type: "lowpass", f: 500, a: 0.005, d: 0.05, peak: 0.12 });
    k.hiss(c.out, t + 0.14, { type: "lowpass", f: 480, a: 0.005, d: 0.05, peak: 0.1 });
  },
  // Letters swirling: a quick cascade of tiny bells circling left and right, then one settles.
  morph: (c) => {
    const { k, t } = c;
    whoosh(c, t, 600, 3000, 0.35, 0.45, 0.07);
    const high = c.scale.slice(4);
    for (let i = 0; i < 14; i++) {
      const at = t + i * 0.045 + rand(0, 0.015);
      const dest = k.pan(c.out, Math.sin(i * 0.9) * 0.7);
      const f = mtof(high[Math.floor(Math.random() * high.length)]! + 12);
      k.tone(dest, at, { f, a: 0.002, d: 0.12, peak: 0.035 });
      k.tone(dest, at, { f: f * 3, a: 0.001, d: 0.04, peak: 0.01 });
    }
    k.bell(c.out, t + 0.72, mtof(c.scale[5]!), 0.07, 0.9);
  },
  "gate-open": (c) => {
    const { k, t } = c;
    thud(c, t, 110, 0.2, 0.12);
    k.hiss(c.out, t, { type: "bandpass", f: 2200, q: 3, a: 0.001, d: 0.03, peak: 0.1 });
    const env = k.env(c.out, t + 0.1, 0.1, 0.05, 0.75);
    const band = k.filter(env, "bandpass", 1100, 9);
    const creak = k.osc(band, "sawtooth", 34, t + 0.1, t + 1);
    creak.frequency.setValueCurveAtTime(
      new Float32Array([34, 52, 40, 61, 45, 38, 30]),
      t + 0.1,
      0.8,
    );
  },
  "gate-shut": (c) => {
    const { k, t } = c;
    const env = k.env(c.out, t, 0.07, 0.03, 0.25);
    const band = k.filter(env, "bandpass", 1000, 9);
    const creak = k.osc(band, "sawtooth", 50, t, t + 0.32);
    creak.frequency.setValueCurveAtTime(new Float32Array([50, 36, 44, 30]), t, 0.28);
    thud(c, t + 0.28, 95, 0.32, 0.2);
    k.bell(c.out, t + 0.29, 2400, 0.03, 0.15);
  },
  // The payoff: a roaring whoomph, a deep boom, and an open chord ringing upward, then the fire's crackle.
  "lamp-roar": (c) => {
    const { k, t } = c;
    c.duck(2.6);
    k.hiss(c.out, t, {
      type: "lowpass",
      f: 120,
      to: 3500,
      q: 1.2,
      a: 0.35,
      d: 1.6,
      peak: 0.34,
      brown: true,
    });
    k.tone(c.out, t, { f: 70, to: 42, a: 0.02, d: 1.2, peak: 0.3 });
    [62, 69, 74, 76, 81, 86].forEach((m, i) =>
      k.bell(c.out, t + 0.25 + i * 0.07, mtof(m), 0.06, 1.8),
    );
    crackles(c, 8, 0.5, 2.2, 0.1);
  },
  "page-turn": (c) => {
    [0, 0.09, 0.16, 0.22, 0.27, 0.31, 0.34].forEach((d) =>
      c.k.hiss(c.out, c.t + d, {
        type: "bandpass",
        f: rand(2500, 5000),
        q: 0.8,
        a: 0.003,
        d: 0.03,
        peak: rand(0.07, 0.11),
      }),
    );
    c.k.hiss(c.out, c.t + 0.42, { type: "lowpass", f: 900, a: 0.01, d: 0.12, peak: 0.1 });
  },
  // The causeway stones bursting up: a surge, three heavy thumps, and an open chord rising into place.
  rise: (c) => {
    const { k, t } = c;
    c.duck(2.4);
    k.hiss(c.out, t, {
      type: "lowpass",
      f: 200,
      to: 1800,
      a: 0.4,
      d: 1.2,
      peak: 0.26,
      brown: true,
    });
    [0.15, 0.32, 0.49].forEach((d) => {
      thud(c, t + d, 115, 0.26, 0.2);
      splashBody(c, t + d + 0.02, 0.08, 0.25);
    });
    const tone = k.filter(c.out, "lowpass", 1400, 0.6);
    [50, 57, 64].forEach((m, i) => {
      const at = t + 0.1 + i * 0.25;
      const end = at + 1.9 - i * 0.2;
      const env = k.gain(tone, 0);
      env.gain.setValueAtTime(SILENT, at);
      env.gain.exponentialRampToValueAtTime(0.06, at + 0.3);
      env.gain.setValueAtTime(0.06, end - 0.9);
      env.gain.exponentialRampToValueAtTime(SILENT, end);
      for (const detune of [-6, 6]) {
        const voice = k.osc(env, "sawtooth", mtof(m - 5), at, end + 0.05);
        voice.detune.value = detune;
        voice.frequency.exponentialRampToValueAtTime(mtof(m), at + 0.5);
      }
    });
    k.bell(c.out, t + 1, mtof(74), 0.07, 1.8);
  },
  bell: (c) => {
    c.k.bell(c.out, c.t, mtof(81), 0.12, 2.4);
    c.k.bell(c.out, c.t + 0.5, mtof(81), 0.05, 1.6);
  },
  // A goal step done: two soft rising notes, quieter than a beat's cadence.
  tick: (c) => {
    c.k.pluck(c.out, c.t, mtof(76), 0.06, 0.3);
    c.k.pluck(c.out, c.t + 0.08, mtof(83), 0.05, 0.45);
  },
  // The keeper starts a line: a soft, short syllable, a little different each time.
  blip: (c) => {
    const f = mtof(67 + rand(-1, 1));
    c.k.tone(c.out, c.t, { type: "triangle", f, to: f * 1.12, a: 0.004, d: 0.07, peak: 0.05 });
    c.k.tone(c.out, c.t + 0.07, {
      type: "triangle",
      f: f * 1.06,
      to: f * 0.95,
      a: 0.004,
      d: 0.06,
      peak: 0.035,
    });
  },
  purr: (c) => {
    const { k, t } = c;
    for (const [d, len, peak] of [
      [0, 0.7, 0.2],
      [0.85, 0.6, 0.14],
    ] as const) {
      const at = t + d;
      const env = k.env(c.out, at, peak, 0.15, len);
      const low = k.filter(env, "lowpass", 380, 0.8);
      const am = k.gain(low, 0.5);
      const depth = k.gain(am.gain, 0.5);
      k.osc(depth, "sine", 26 - d * 3, at, at + len + 0.2);
      k.noise(am, at, at + len + 0.2, true);
    }
  },
  refused: (c) => {
    const soft = c.k.filter(c.out, "lowpass", 1200, 0.7);
    c.k.tone(soft, c.t, { type: "triangle", f: mtof(59), a: 0.01, d: 0.1, peak: 0.11 });
    c.k.tone(soft, c.t + 0.12, { type: "triangle", f: mtof(55), a: 0.01, d: 0.16, peak: 0.09 });
  },
  crossing: (c) => {
    whoosh(c, c.t, 500, 1500, 0.15, 0.4, 0.09);
    c.k.hiss(c.out, c.t + 0.05, { type: "lowpass", f: 1200, to: 500, a: 0.01, d: 0.25, peak: 0.1 });
    [74, 76, 81].forEach((m, i) => c.k.pluck(c.out, c.t + 0.1 + i * 0.1, mtof(m), 0.06, 0.6));
  },
  "beacon-lit": (c) => {
    const { k, t } = c;
    c.duck(3.2);
    k.bell(c.out, t, mtof(50), 0.2, 3.5);
    k.hiss(c.out, t, {
      type: "lowpass",
      f: 150,
      to: 2500,
      a: 0.4,
      d: 1.4,
      peak: 0.18,
      brown: true,
    });
    for (const [ratio, peak] of [
      [1, 0.08],
      [2, 0.04],
      [3, 0.02],
    ] as const) {
      k.tone(c.out, t, { f: mtof(50) * ratio, a: 1.2, d: 2, peak });
    }
    [74, 78, 81, 86, 90, 93, 98].forEach((m, i) =>
      k.tone(c.out, t + 0.3 + i * 0.08, { f: mtof(m), a: 0.01, d: 0.9, peak: 0.035 }),
    );
  },
  // The needle swings: a ratchet that slows to a stop, then a glassy ting.
  "beacon-aim": (c) => {
    const { k, t } = c;
    let at = t;
    for (let i = 0; i < 14; i++) {
      k.hiss(c.out, at, { type: "bandpass", f: 3000, q: 4, a: 0.001, d: 0.012, peak: 0.07 });
      at += 0.04 + i * 0.006;
    }
    k.tone(c.out, t, { type: "triangle", f: 300, to: 480, glide: 1, a: 0.1, d: 1, peak: 0.025 });
    k.bell(c.out, at + 0.08, mtof(81), 0.1, 1.8);
    k.bell(c.out, at + 0.1, mtof(88), 0.035, 1.2);
  },
  // Wren's reply from the west: a distant horn and bell on each mark of the W, three times, in step with the west
  // light (REPLY in render.ts).
  "west-reply": (c) => {
    const { k, t } = c;
    c.duck(10.8);
    const soft = k.filter(c.out, "lowpass", 1400, 0.7);
    const pulses: readonly (readonly [number, number, readonly number[]])[] = [
      [0, 0.28, [62, 69]],
      [0.6, 0.85, [62, 66, 74]],
      [1.8, 0.85, [62, 69, 74, 78]],
    ];
    for (const cycle of [0, 3.6, 7.2])
      for (const [offset, len, notes] of pulses) {
        const at = t + cycle + offset;
        for (const midi of notes)
          k.tone(soft, at, { type: "triangle", f: mtof(midi), a: 0.03, d: len, peak: 0.055 });
        k.bell(c.out, at, mtof(notes.at(-1)! + 12), 0.045, len + 0.45);
      }
  },
  // The ending: a long swell on the suspended chord that finally lets go.
  dawn: (c) => {
    const { k, t } = c;
    c.duck(7);
    c.resolveScore();
    cadence(c, true);
    k.hiss(c.out, t, { type: "highpass", f: 5000, a: 3, d: 4, peak: 0.03 });
    k.tone(c.out, t + 3.2, { f: mtof(38), a: 0.3, d: 4, peak: 0.16 });
  },
  // The early sun: the same swell, flat and grey. Open fifths, no fall to F#, a dull bell.
  "grey-dawn": (c) => {
    const { k, t } = c;
    c.duck(4);
    const tone = k.filter(c.out, "lowpass", 600, 0.5);
    const env = k.gain(tone, 0);
    env.gain.setValueAtTime(SILENT, t);
    env.gain.exponentialRampToValueAtTime(1, t + 1.5);
    env.gain.setValueAtTime(1, t + 2.8);
    env.gain.exponentialRampToValueAtTime(SILENT, t + 5.2);
    for (const m of [50, 57, 62]) k.osc(k.gain(env, 0.05), "triangle", mtof(m), t, t + 5.3);
    k.tone(c.out, t + 1.4, { type: "triangle", f: mtof(50), a: 0.005, d: 1.2, peak: 0.08 });
  },
  parcel: (c) => {
    rustle(c, c.t, 3, 0.06);
    question(c, c.t + 0.12);
  },
  swim: (c) => {
    c.k.hiss(c.out, c.t, {
      type: "lowpass",
      f: rand(800, 1000),
      to: 1500,
      q: 1,
      a: 0.06,
      d: 0.18,
      peak: rand(0.09, 0.13),
    });
    c.k.hiss(c.out, c.t + 0.04, { type: "highpass", f: 3000, a: 0.01, d: 0.1, peak: 0.03 });
    const f = rand(450, 550);
    c.k.tone(c.out, c.t + 0.1, { f, to: f * 1.6, a: 0.003, d: 0.04, peak: 0.03 });
  },
};

const VOICES: Readonly<Record<Voice, (c: Cue) => void>> = {
  wood: (c) => {
    knock(c, c.t, 330, 0.16);
    knock(c, c.t + 0.11, 370, 0.12);
  },
  stone: (c) => {
    c.k.tone(c.out, c.t, { f: 95, to: 55, a: 0.003, d: 0.3, peak: 0.28 });
    c.k.hiss(c.out, c.t, { type: "lowpass", f: 500, a: 0.003, d: 0.18, peak: 0.14, brown: true });
    c.k.hiss(c.out, c.t + 0.01, { type: "bandpass", f: 1800, q: 1, a: 0.002, d: 0.1, peak: 0.04 });
  },
  metal: (c) => {
    for (const [d, f, peak] of [
      [0, 1046, 0.07],
      [0.09, 1110, 0.04],
    ] as const) {
      for (const [ratio, gain, len] of [
        [1, 1, 0.9],
        [2.76, 0.5, 0.4],
        [5.4, 0.3, 0.2],
        [8.9, 0.15, 0.1],
      ] as const) {
        c.k.tone(c.out, c.t + d, { f: f * ratio, a: 0.001, d: len, peak: peak * gain });
      }
    }
  },
  fire: (c) => {
    c.k.hiss(c.out, c.t, {
      type: "lowpass",
      f: 300,
      to: 2000,
      a: 0.08,
      d: 0.35,
      peak: 0.26,
      brown: true,
    });
    crackles(c, 6, 0.05, 0.45, 0.16);
  },
  creature: (c) => {
    const { k, t } = c;
    const soft = k.filter(c.out, "lowpass", 1500, 1);
    const env = k.env(soft, t, 0.08, 0.02, 0.24);
    const voice = k.osc(env, "square", 420, t, t + 0.3);
    voice.frequency.exponentialRampToValueAtTime(720, t + 0.08);
    voice.frequency.exponentialRampToValueAtTime(520, t + 0.24);
  },
  food: (c) => {
    c.k.tone(c.out, c.t, { f: 330, to: 520, a: 0.005, d: 0.07, peak: 0.11 });
    c.k.tone(c.out, c.t + 0.1, { f: 440, to: 700, a: 0.005, d: 0.08, peak: 0.1 });
  },
  paper: (c) => {
    rustle(c, c.t, 4, 0.16);
    c.k.hiss(c.out, c.t + 0.17, { type: "lowpass", f: 1200, a: 0.005, d: 0.06, peak: 0.12 });
  },
  light: (c) => {
    [81, 86, 88, 93].forEach((m, i) =>
      c.k.tone(c.out, c.t + i * 0.05, { f: mtof(m), a: 0.08, d: 0.9, peak: 0.045 }),
    );
  },
  parcel: (c) => {
    rustle(c, c.t, 3, 0.06);
    question(c, c.t + 0.12);
  },
};

// What each motion sounds like. A fire that goes out is a rewrite to ash too, so its law picks a quieter sound.
const MOTION_SOUND: Partial<Record<Motion, Sfx>> = {
  hop: "pickup",
  toss: "putdown",
  sink: "plop",
  rise: "rise",
  fall: "splash",
  carried: "gull-swoop",
  blown: "gust",
  morph: "morph",
  burn: "burn",
  break: "crack",
};

export function stepSound(motion: Motion, law: Law): Sfx | null {
  if (law === "doused") return "douse";
  if (law === "out") return "hiss";
  return MOTION_SOUND[motion] ?? null;
}

// Seconds between two plays of the same sound. Anything unlisted waits 80 ms.
const GAP: Readonly<Partial<Record<Sfx, number>>> = {
  "step-sand": 0.06,
  "step-grass": 0.06,
  "step-wood": 0.06,
  "step-wet": 0.06,
  swim: 0.12,
  splash: 0.12,
  plop: 0.12,
  washup: 0.3,
  hiss: 0.25,
  crack: 0.25,
  bump: 0.15,
  gust: 0.5,
  "gull-cry": 1.2,
  "gull-swoop": 0.5,
  morph: 0.12,
  "gate-open": 0.5,
  "gate-shut": 0.5,
  "lamp-roar": 1.5,
  "page-turn": 0.4,
  rise: 1.5,
  bell: 0.4,
  tick: 0.3,
  blip: 0.3,
  purr: 1,
  refused: 0.25,
  crossing: 0.6,
  "beacon-lit": 2,
  "beacon-aim": 1.2,
  "west-reply": 10,
  dawn: 6,
  "grey-dawn": 4,
};

const STEPS: ReadonlySet<Sfx> = new Set<Sfx>(["step-sand", "step-grass", "step-wood", "step-wet"]);
const MAX_ACTIVE = 260;

// ---------------------------------------------------------------------------------------------------------------
// The engine

interface Graph {
  readonly master: GainNode;
  readonly reverb: GainNode;
  readonly waves: GainNode;
  readonly wind: GainNode;
  readonly chirps: GainNode;
  readonly duck: GainNode;
  readonly tone: BiquadFilterNode;
  readonly layer1: GainNode;
  readonly layer2: GainNode;
  readonly sfx: GainNode;
  readonly bells: GainNode;
  readonly sea: readonly SeaChannel[];
  readonly windBand: BiquadFilterNode;
  readonly windWhistle: BiquadFilterNode;
  readonly windLevel: GainNode;
}

interface SeaChannel {
  readonly level: GainNode;
  readonly colour: BiquadFilterNode;
  readonly foam: GainNode;
  next: number;
}

type AudioContextClass = new () => AudioContext;

function contextClass(): AudioContextClass | undefined {
  const scope = globalThis as unknown as {
    AudioContext?: AudioContextClass;
    webkitAudioContext?: AudioContextClass;
  };
  return scope.AudioContext ?? scope.webkitAudioContext;
}

class Engine implements IslandAudio {
  private ctx: AudioContext | undefined;
  private kit: Kit | undefined;
  private graph: Graph | undefined;
  private scene: Scene | undefined;
  private mix: Mix | undefined;
  private isMuted = false;
  private hidden = false;
  private disposed = false;
  private ticker: ReturnType<typeof setInterval> | undefined;
  private sleeper: ReturnType<typeof setTimeout> | undefined;
  private readonly score = new Score(Date.now());
  private readonly last = new Map<string, number>();
  private windNext = 0;
  private chirpNext = Number.POSITIVE_INFINITY;
  private cricketNext = 0;
  private chimeAt = 0;

  get unlocked(): boolean {
    return this.ctx !== undefined;
  }

  get muted(): boolean {
    return this.isMuted;
  }

  set muted(value: boolean) {
    if (value === this.isMuted) return;
    this.isMuted = value;
    if (this.ctx && this.graph) {
      const gain = this.graph.master.gain;
      hold(gain, this.ctx.currentTime);
      gain.setTargetAtTime(value ? 0 : VOLUME, this.ctx.currentTime, 0.08);
    }
    this.sync();
  }

  unlock(): void {
    if (this.disposed) return;
    if (this.ctx) {
      this.sync();
      return;
    }
    const Context = contextClass();
    if (!Context) return;
    let ctx: AudioContext;
    try {
      ctx = new Context();
    } catch {
      return;
    }
    this.ctx = ctx;
    this.kit = new Kit(
      ctx,
      bufferOf(ctx, [noiseAt(ctx.sampleRate, false)]),
      bufferOf(ctx, [noiseAt(ctx.sampleRate, true)]),
    );
    this.graph = this.build(ctx, this.kit);
    if (this.scene) this.apply(this.scene, true);
    this.sync();
  }

  setHidden(hidden: boolean): void {
    if (hidden === this.hidden) return;
    this.hidden = hidden;
    this.sync();
  }

  setScene(scene: Scene): void {
    if (sameScene(this.scene, scene)) return;
    this.scene = { light: scene.light, layers: scene.layers, region: scene.region };
    if (this.ctx) this.apply(this.scene, false);
  }

  sfx(name: Sfx, options?: { readonly pan?: number; readonly gain?: number }): void {
    const now = this.admit(name, GAP[name] ?? 0.08);
    if (now === undefined) return;
    const pan = clamp((options?.pan ?? 0) + (STEPS.has(name) ? rand(-0.08, 0.08) : 0), -1, 1);
    // No two plays of a cue at quite the same level.
    const gain = (options?.gain ?? 1) * rand(0.85, 1.05);
    this.play(SOUNDS[name], now, this.graph!.sfx, clamp(gain, 0, 2), pan);
  }

  chime(line: number): void {
    const n = Math.abs(Math.trunc(Number.isFinite(line) ? line : 1));
    const now = this.admit(`chime:${n}`, 0.05);
    if (now === undefined) return;
    // A chain of writes arrives at once; spread its chimes into a quick arpeggio rather than a cluster.
    const at = Math.max(now, this.chimeAt + 0.075);
    if (at - now > 0.6) return;
    this.chimeAt = at;
    const i = (Math.max(n, 1) - 1) % 15;
    const steps = this.score.resolved ? RESOLVED_STEPS : OPEN_STEPS;
    const midi = 62 + 12 * Math.floor(i / 5) + steps[i % 5]!;
    const dest = this.kit!.pan(this.graph!.bells, (i / 14) * 0.6 - 0.3);
    this.kit!.bell(dest, at, mtof(midi), 0.15, 1.8);
  }

  voice(voice: Voice): void {
    const now = this.admit(`voice:${voice}`, 0.12);
    if (now === undefined) return;
    this.play(VOICES[voice], now, this.graph!.sfx, 1, 0);
  }

  resolve(): void {
    const now = this.admit("resolve", 1.5);
    if (now === undefined) return;
    this.score.resolveNext = true;
    this.play(
      (c) => {
        c.duck(2.4);
        cadence(c, false);
      },
      now,
      this.graph!.sfx,
      1,
      0,
    );
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopTicking();
    if (this.sleeper !== undefined) clearTimeout(this.sleeper);
    this.sleeper = undefined;
    const ctx = this.ctx;
    this.ctx = undefined;
    this.kit = undefined;
    this.graph = undefined;
    if (ctx) void ctx.close().catch(noop);
  }

  // ---- internals

  // The time to play at, or undefined when the sound shouldn't play: locked, muted, hidden, too soon, or too busy.
  private admit(key: string, gap: number): number | undefined {
    const ctx = this.ctx;
    if (!ctx || !this.kit || this.isMuted || this.hidden || this.disposed) return undefined;
    if (this.kit.active > MAX_ACTIVE) return undefined;
    const now = ctx.currentTime;
    const last = this.last.get(key);
    if (last !== undefined && now - last < gap && now >= last) return undefined;
    this.last.set(key, now);
    return now + 0.01;
  }

  private play(
    sound: (c: Cue) => void,
    t: number,
    bus: AudioNode,
    gain: number,
    pan: number,
  ): void {
    const kit = this.kit!;
    const out = kit.gain(kit.pan(bus, pan), gain);
    sound({
      k: kit,
      t,
      out,
      scale: this.score.scale,
      duck: (seconds) => this.duck(seconds),
      resolveScore: () => {
        this.score.resolved = true;
      },
    });
  }

  private duck(seconds: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.graph) return;
    const gain = this.graph.duck.gain;
    const now = ctx.currentTime;
    hold(gain, now);
    gain.setTargetAtTime(0.35, now, 0.1);
    gain.setTargetAtTime(1, now + seconds, 0.7);
  }

  private build(ctx: AudioContext, k: Kit): Graph {
    const master = k.gain(ctx.destination, this.isMuted ? 0 : VOLUME);
    const clip = ctx.createWaveShaper();
    clip.curve = makeClipCurve();
    clip.connect(master);
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -3;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.12;
    limiter.connect(clip);
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -16;
    compressor.knee.value = 10;
    compressor.ratio.value = 3.5;
    compressor.attack.value = 0.006;
    compressor.release.value = 0.25;
    compressor.connect(limiter);
    const mix = k.gain(compressor, 1);

    const reverb = k.gain(mix, 1);
    const convolver = ctx.createConvolver();
    convolver.buffer = bufferOf(ctx, room(ctx.sampleRate));
    convolver.connect(reverb);
    const send = k.gain(convolver, 1);

    const ambience = k.gain(mix, 0.3);
    const waves = k.gain(ambience, 0);
    const wind = k.gain(ambience, 0);
    const chirps = k.gain(ambience, 0);
    chirps.connect(k.gain(send, 0.3));

    const music = k.gain(mix, 0.5);
    music.connect(k.gain(send, 0.45));
    const duck = k.gain(music, 1);
    const tone = k.filter(duck, "lowpass", 1500, 0.5);
    const layer1 = k.gain(tone, 0);
    const layer2 = k.gain(tone, 0);

    const sfx = k.gain(mix, 0.85);
    sfx.connect(k.gain(send, 0.18));
    const bells = k.gain(sfx, 0.7);
    bells.connect(k.gain(send, 0.5));

    const now = ctx.currentTime;
    const sea = [-0.6, 0.6].map((side, i): SeaChannel => {
      const out = k.pan(waves, side);
      const level = k.gain(out, 0.12);
      const colour = k.filter(level, "lowpass", 400, 0.5);
      k.loop(colour, true, now);
      const foam = k.gain(out, 0);
      k.loop(k.filter(foam, "highpass", 2500, 0.5), false, now);
      return { level, colour, foam, next: now + 0.2 + i * 2.6 };
    });
    k.loop(k.filter(k.gain(waves, 0.35), "lowpass", 160, 0.5), true, now);

    const windLevel = k.gain(wind, 0.4);
    const windBand = k.filter(windLevel, "bandpass", 600, 1);
    const whistle = k.gain(windLevel, 0.25);
    const windWhistle = k.filter(whistle, "bandpass", 1300, 10);
    const air = k.loop(windBand, false, now);
    air.connect(windWhistle);
    this.windNext = now;

    return {
      master,
      reverb,
      waves,
      wind,
      chirps,
      duck,
      tone,
      layer1,
      layer2,
      sfx,
      bells,
      sea,
      windBand,
      windWhistle,
      windLevel,
    };
  }

  private apply(scene: Scene, instant: boolean): void {
    const ctx = this.ctx;
    const g = this.graph;
    if (!ctx || !g) return;
    const mix = mixOf(scene);
    const before = this.mix;
    this.mix = mix;
    const now = ctx.currentTime;
    const tc = instant ? 0.02 : 0.5;
    const to = (param: AudioParam, value: number) => {
      hold(param, now);
      param.setTargetAtTime(value, now, tc);
    };
    to(g.waves.gain, 0.9 * mix.waves);
    to(g.wind.gain, 0.5 * mix.wind);
    to(g.chirps.gain, Math.max(mix.chirps, mix.crickets));
    to(g.tone.frequency, mix.cut);
    to(g.layer1.gain, mix.l1);
    to(g.layer2.gain, mix.l2);
    to(g.reverb.gain, mix.reverb);
    if (scene.light === "morning") this.score.resolved = true;
    if (mix.chirps > 0 && (!before || before.chirps === 0)) this.chirpNext = now + 0.8;
    if (mix.chirps === 0) this.chirpNext = Number.POSITIVE_INFINITY;
  }

  // Run the context and the scheduler only while someone can hear them.
  private sync(): void {
    const ctx = this.ctx;
    if (!ctx || this.disposed) return;
    if (this.sleeper !== undefined) clearTimeout(this.sleeper);
    this.sleeper = undefined;
    if (!this.hidden && !this.isMuted) {
      if (ctx.state !== "running") void ctx.resume().catch(noop);
      this.startTicking();
      return;
    }
    this.stopTicking();
    if (this.hidden) {
      void ctx.suspend().catch(noop);
    } else {
      // Let the mute fade finish before going quiet for real.
      this.sleeper = setTimeout(() => {
        this.sleeper = undefined;
        if (this.ctx === ctx && this.isMuted) void ctx.suspend().catch(noop);
      }, 500);
    }
  }

  private startTicking(): void {
    if (this.ticker !== undefined) return;
    this.ticker = setInterval(() => this.tick(), 100);
    this.tick();
  }

  private stopTicking(): void {
    if (this.ticker !== undefined) clearInterval(this.ticker);
    this.ticker = undefined;
  }

  private tick(): void {
    const ctx = this.ctx;
    if (!ctx || !this.graph || !this.kit || ctx.state !== "running") return;
    const now = ctx.currentTime;
    const horizon = now + 0.6;
    this.sea(now, horizon);
    this.windWalk(horizon);
    this.birds(horizon);
    this.crickets(now, horizon);
    this.music(now, horizon);
  }

  // Each side of the sea swells and falls on its own uneven clock, so the waves never fall into step.
  private sea(now: number, horizon: number): void {
    for (const ch of this.graph!.sea) {
      if (ch.next < now) ch.next = now + 0.05;
      while (ch.next < horizon) {
        const t = ch.next;
        const rise = rand(1.4, 3);
        const fall = rand(2.4, 4.5);
        const peak = rand(0.45, 1);
        ch.level.gain.setValueAtTime(0.12, t);
        ch.level.gain.linearRampToValueAtTime(peak, t + rise);
        ch.level.gain.linearRampToValueAtTime(0.12, t + rise + fall);
        ch.colour.frequency.setValueAtTime(380, t);
        ch.colour.frequency.linearRampToValueAtTime(rand(550, 1300), t + rise);
        ch.colour.frequency.linearRampToValueAtTime(380, t + rise + fall);
        ch.foam.gain.setValueAtTime(0, t + rise * 0.7);
        ch.foam.gain.linearRampToValueAtTime(peak * 0.3, t + rise + 0.2);
        ch.foam.gain.linearRampToValueAtTime(0, t + rise + fall * 0.7);
        ch.next = t + rise + fall + rand(0, 1.2);
      }
    }
  }

  private windWalk(horizon: number): void {
    const g = this.graph!;
    const pitch = this.mix?.windPitch ?? 1;
    while (this.windNext < horizon) {
      const t = Math.max(this.windNext, this.ctx!.currentTime);
      g.windBand.frequency.setTargetAtTime(rand(350, 1000) * pitch, t, 1.2);
      g.windWhistle.frequency.setTargetAtTime(rand(900, 1800) * pitch, t, 2);
      g.windLevel.gain.setTargetAtTime(rand(0.15, 1), t, 1.5);
      this.windNext = t + rand(2, 5);
    }
  }

  private birds(horizon: number): void {
    const k = this.kit!;
    while (this.chirpNext < horizon) {
      const t = this.chirpNext;
      const dest = k.pan(this.graph!.chirps, rand(-0.8, 0.8));
      const kind = Math.floor(Math.random() * 3);
      const base = rand(2400, 3800);
      let at = t;
      const count = 2 + Math.floor(Math.random() * 4);
      for (let i = 0; i < count; i++) {
        const d = kind === 2 ? 0.04 : rand(0.06, 0.1);
        const [f, to] =
          kind === 0
            ? [base, base * 1.35]
            : kind === 1
              ? [base * 1.3, base]
              : [i % 2 ? base * 1.2 : base, i % 2 ? base * 1.25 : base * 1.05];
        k.tone(dest, at, { f, to, a: 0.006, d, peak: rand(0.02, 0.04) });
        at += d + (kind === 2 ? 0.025 : rand(0.04, 0.09));
      }
      this.chirpNext = t + rand(1.5, 6);
    }
  }

  // Night insects in the grass: short trills at slightly different pitches, never in step.
  private crickets(now: number, horizon: number): void {
    if (!this.mix?.crickets) return;
    const k = this.kit!;
    if (this.cricketNext < now) this.cricketNext = now + rand(0.2, 1);
    while (this.cricketNext < horizon) {
      const t = this.cricketNext;
      const dest = k.pan(this.graph!.chirps, rand(-0.9, 0.9));
      const f = rand(4300, 5200);
      const peak = rand(0.008, 0.016);
      const count = 3 + Math.floor(Math.random() * 5);
      for (let i = 0; i < count; i++) k.tone(dest, t + i * 0.045, { f, a: 0.004, d: 0.02, peak });
      this.cricketNext = t + rand(0.5, 2.2);
    }
  }

  // ---- the score

  private music(now: number, horizon: number): void {
    const mix = this.mix;
    const s = this.score;
    if (!mix || mix.l1 === 0) {
      s.playing = false;
      return;
    }
    if (!s.playing) {
      s.playing = true;
      s.nextBar = now + 0.1;
      s.bar = 0;
      s.chordLeft = 0;
      s.question = undefined;
    }
    if (s.nextBar < now) s.nextBar = now + 0.05;
    while (s.nextBar < horizon) {
      const beat = 60 / mix.bpm;
      this.bar(s.nextBar, beat, mix);
      s.nextBar += 4 * beat;
      s.bar += 1;
    }
  }

  private bar(t: number, beat: number, mix: Mix): void {
    const s = this.score;
    const r = s.rng;
    const barLen = 4 * beat;
    if (s.bar % 8 === 0) {
      s.arp = Math.floor(r() * ARPS.length);
      s.bass = Math.floor(r() * BASS.length);
      s.lift = r() < (mix.chirps > 0 ? 0.35 : 0.12) ? 12 : 0;
      s.sparse = s.bar > 0 && r() < 0.18;
    }
    s.intensity = clamp(s.intensity + (r() - 0.5) * 0.18 + (0.5 - s.intensity) * 0.05, 0.1, 0.95);
    if (s.chordLeft <= 0) {
      const first = s.bar === 0;
      s.chord = first ? s.tonic : s.nextChord();
      s.chordLeft = first
        ? 4
        : weighted(r, [
            [2, 0.65],
            [1, 0.15],
            [4, 0.2],
          ] as const);
      this.pad(t, s.chordLeft * barLen, CHORDS[s.chord], mix);
    }
    const chord = CHORDS[s.chord];
    s.chordLeft -= 1;
    if (s.bar >= 2 && s.bar % 2 === 0) this.phrase(t, beat, chord, mix);
    if (mix.l2 > 0 && !mix.hollow) {
      this.bassLine(t, beat, chord);
      this.arpeggio(t, beat, chord, mix);
    }
  }

  private pad(t: number, dur: number, chord: Chord, mix: Mix): void {
    const k = this.kit!;
    const attack = Math.min(1.2, dur * 0.3);
    const release = 1.8;
    const end = t + dur + release;
    const cut = 650 + 650 * mix.warmth;
    const filter = k.filter(this.graph!.layer1, "lowpass", cut * 0.7, 0.6);
    filter.frequency.setValueAtTime(cut * 0.7, t);
    filter.frequency.linearRampToValueAtTime(cut, t + dur);
    const level = k.gain(filter, 0);
    level.gain.setValueAtTime(SILENT, t);
    level.gain.exponentialRampToValueAtTime(1, t + attack);
    level.gain.setValueAtTime(1, t + dur);
    level.gain.exponentialRampToValueAtTime(SILENT, end);
    if (mix.hollow) {
      for (const m of [chord.root + 12, chord.root + 19, chord.root + 24]) {
        k.osc(k.gain(level, 0.07), "sine", mtof(m), t, end + 0.05);
      }
      return;
    }
    const type: OscillatorType = mix.warmth > 0.5 ? "sawtooth" : "triangle";
    const each = type === "sawtooth" ? 0.028 : 0.05;
    for (const m of chord.pad) {
      for (const detune of [-6, 6]) {
        const voice = k.osc(k.gain(level, each), type, mtof(m), t, end + 0.05);
        voice.detune.value = detune;
      }
    }
  }

  private phrase(t: number, beat: number, chord: Chord, mix: Mix): void {
    const s = this.score;
    const r = s.rng;
    const answering = s.bar % 4 === 2 && s.question !== undefined;
    const restChance = mix.hollow ? 0.55 : 0.18 + (1 - s.intensity) * 0.25 + (s.sparse ? 0.4 : 0);
    if (r() < (answering ? restChance * 0.4 : restChance)) {
      s.question = undefined;
      return;
    }
    let motif: Motif;
    if (answering) motif = s.answer(s.question!);
    else if (s.motifs.length > 0 && r() < 0.55) motif = s.vary(pick(r, s.motifs));
    else motif = s.freshMotif(2 + s.intensity * 6);
    s.question = answering ? undefined : motif;

    const scale = s.scale;
    const max = scale.length - 1;
    const pcs = new Set(chord.pad.map((m) => m % 12));
    const home = new Set([2]);
    const cell = CELLS[motif.cell]!;
    let index = nearestTone(scale, clamp(s.index + Math.round(between(r, -2, 2)), 0, max), pcs);
    const shift = mix.hollow ? -12 : s.lift;
    cell.forEach(([slot, len], i) => {
      if (i > 0) index = reflect(index + motif.steps[i]!, max);
      const last = i === cell.length - 1;
      if (last)
        index = nearestTone(scale, index, answering && chord === CHORDS[s.tonic] ? home : pcs);
      else if ((slot === 0 || slot === 8) && r() < 0.7) index = nearestTone(scale, index, pcs);
      const at = t + (slot * beat) / 2 + between(r, -0.008, 0.012);
      const vel = (slot % 4 === 0 ? 1 : 0.8) * between(r, 0.8, 1);
      this.flute(at, (len * beat) / 2, scale[index]! + shift, vel, mix);
    });
    s.index = index;
  }

  private flute(t: number, dur: number, midi: number, vel: number, mix: Mix): void {
    const k = this.kit!;
    const f = mtof(midi);
    const peak = 0.11 * vel;
    const release = 0.35;
    const env = k.gain(this.graph!.layer1, 0);
    env.gain.setValueAtTime(SILENT, t);
    env.gain.exponentialRampToValueAtTime(peak, t + 0.045);
    env.gain.exponentialRampToValueAtTime(peak * 0.55, t + Math.max(0.05, dur));
    env.gain.exponentialRampToValueAtTime(SILENT, t + dur + release);
    const stop = t + dur + release + 0.05;
    k.osc(env, mix.hollow ? "sine" : "triangle", f, t, stop);
    k.osc(k.gain(env, 0.12), "sine", f * 2, t, stop);
  }

  private bassLine(t: number, beat: number, chord: Chord): void {
    const s = this.score;
    const k = this.kit!;
    for (const [at, len, interval] of BASS[s.bass]!) {
      const start = t + at * beat;
      const dur = len * beat;
      const f = mtof(chord.root + interval);
      const env = k.gain(this.graph!.layer2, 0);
      env.gain.setValueAtTime(SILENT, start);
      env.gain.exponentialRampToValueAtTime(0.16, start + 0.03);
      env.gain.exponentialRampToValueAtTime(0.06, start + dur);
      env.gain.exponentialRampToValueAtTime(SILENT, start + dur + 0.3);
      k.osc(env, "sine", f, start, start + dur + 0.35);
      k.osc(k.gain(env, 0.3), "triangle", f * 2, start, start + dur + 0.35);
    }
  }

  private arpeggio(t: number, beat: number, chord: Chord, mix: Mix): void {
    const s = this.score;
    const r = s.rng;
    if (r() > 0.45 + 0.5 * s.intensity) return;
    const k = this.kit!;
    const tones = [...chord.pad].sort((a, b) => a - b).map((m) => m + 12);
    ARPS[s.arp]!.forEach((which, i) => {
      if (which < 0 || r() < 0.12) return;
      const at = t + (i * beat) / 2 + between(r, -0.006, 0.01);
      const vel = (i % 2 === 0 ? 1 : 0.75) * between(r, 0.7, 1);
      k.pluck(
        this.graph!.layer2,
        at,
        mtof(tones[which]! + (mix.chirps > 0 && r() < 0.2 ? 12 : 0)),
        0.07 * vel,
        1.1,
      );
    });
  }
}

export function createIslandAudio(): IslandAudio {
  return new Engine();
}
