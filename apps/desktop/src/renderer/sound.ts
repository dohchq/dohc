import { windowFocused } from "./windowFocus";

// Off until someone turns it on, and for this device, not for one home.
const KEY = "dohc:sound";
const GAP_MS = 100;
const IDLE_MS = 1_000;

/** Each note slides between two pitches, in Hz, while it fades from its peak level. */
type Note = { from: number; to: number; peak: number; after: number; seconds: number };
const SOUNDS = {
  snap: [{ from: 1_800, to: 1_400, peak: 0.02, after: 0, seconds: 0.03 }],
  drop: [{ from: 320, to: 160, peak: 0.08, after: 0, seconds: 0.09 }],
  done: [
    { from: 660, to: 660, peak: 0.04, after: 0, seconds: 0.14 },
    { from: 880, to: 880, peak: 0.04, after: 0.09, seconds: 0.2 },
  ],
} satisfies Record<string, Note[]>;

let context: AudioContext | null = null;
let idle = 0;
const last = new Map<string, number>();

export function soundOn(): boolean {
  try {
    return localStorage.getItem(KEY) === "on";
  } catch {
    return false;
  }
}

/** Remembers the choice. Turning sound on plays one, so its level is no surprise later. */
export function setSoundOn(on: boolean): void {
  try {
    if (on) localStorage.setItem(KEY, "on");
    else localStorage.removeItem(KEY);
  } catch {
    // Without storage, sound stays off.
  }
  if (on) return playSound("drop");
  window.clearTimeout(idle);
  void context?.close().catch(() => undefined);
  context = null;
  last.clear();
}

/** Plays while dohc has focus. */
export function playSound(name: keyof typeof SOUNDS): void {
  if (!soundOn() || !windowFocused()) return;
  const now = performance.now();
  if (now - (last.get(name) ?? -Infinity) < GAP_MS) return;
  last.set(name, now);
  window.clearTimeout(idle);
  // Sound is an extra. What it marks has already happened.
  void start(SOUNDS[name]).catch(() => undefined);
}

async function start(notes: readonly Note[]): Promise<void> {
  const audio = (context ??= new AudioContext());
  // Always asked, as a rest still taking hold reads as running and would swallow a short note.
  await audio.resume();
  if (context !== audio) return;
  // Focus can go while the audio wakes.
  for (const note of windowFocused() ? notes : []) {
    const from = audio.currentTime + note.after;
    const end = from + note.seconds;
    const tone = audio.createOscillator();
    const level = audio.createGain();
    tone.frequency.setValueAtTime(note.from, from);
    tone.frequency.exponentialRampToValueAtTime(note.to, end);
    level.gain.setValueAtTime(0, from);
    level.gain.linearRampToValueAtTime(note.peak, from + 0.004);
    level.gain.exponentialRampToValueAtTime(0.0001, end);
    tone.connect(level).connect(audio.destination);
    tone.start(from);
    tone.stop(end);
  }
  window.clearTimeout(idle);
  idle = window.setTimeout(() => void audio.suspend().catch(() => undefined), IDLE_MS);
}
