// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { playSound, setSoundOn, soundOn } from "./sound";
import { windowFocused } from "./windowFocus";

vi.mock("./windowFocus", () => ({ windowFocused: vi.fn() }));

const made: FakeAudio[] = [];
class FakeAudio {
  state = "running";
  currentTime = 0;
  destination = {};
  tones = 0;
  constructor() {
    made.push(this);
  }
  resume = vi.fn(async (): Promise<void> => void (this.state = "running"));
  suspend = vi.fn(async () => void (this.state = "suspended"));
  close = vi.fn(async () => void (this.state = "closed"));
  private param = {
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    exponentialRampToValueAtTime: vi.fn(),
  };
  createOscillator() {
    // A note asked of resting audio is lost.
    if (this.state === "running") this.tones += 1;
    return { frequency: this.param, connect: (to: object) => to, start: vi.fn(), stop: vi.fn() };
  }
  createGain() {
    return { gain: this.param, connect: (to: object) => to };
  }
}
const focus = vi.mocked(windowFocused);
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const tones = async () => {
  await pass(0);
  return made.reduce((sum, audio) => sum + audio.tones, 0);
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("AudioContext", FakeAudio);
  focus.mockReturnValue(true);
});
afterEach(() => {
  setSoundOn(false);
  made.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("is off at first, and makes nothing to play with while off", async () => {
  expect(soundOn()).toBe(false);
  playSound("snap");
  playSound("done");
  await pass(0);
  expect(made).toEqual([]);
});

it("plays once when turned on, rests when idle, and wakes for the next sound", async () => {
  setSoundOn(true);
  expect(soundOn()).toBe(true);
  expect(made).toHaveLength(1);
  expect(await tones()).toBe(1);
  await pass(900);
  expect(made[0]!.suspend).not.toHaveBeenCalled();
  await pass(200);
  expect(made[0]!.suspend).toHaveBeenCalledOnce();
  expect(made[0]!.state).toBe("suspended");
  playSound("done");
  expect(await tones()).toBe(3);
  expect(made).toHaveLength(1);
  setSoundOn(false);
  expect(made[0]!.close).toHaveBeenCalledOnce();
  playSound("drop");
  await pass(0);
  expect(made).toHaveLength(1);
});

it("waits for the audio to wake before a note, and plays none if turned off meanwhile", async () => {
  setSoundOn(true);
  await pass(1_100);
  const audio = made[0]!;
  let wake = () => {};
  audio.resume.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        wake = () => {
          audio.state = "running";
          resolve();
        };
      }),
  );
  playSound("snap");
  // Slower than the rest that follows a sound, which must not cut in.
  await pass(1_500);
  expect(await tones()).toBe(1);
  wake();
  expect(await tones()).toBe(2);
  playSound("snap");
  setSoundOn(false);
  wake();
  expect(await tones()).toBe(2);
});

it("stays silent in an unfocused window, also when focus goes while the audio wakes", async () => {
  setSoundOn(true);
  await pass(1_100);
  focus.mockReturnValue(false);
  playSound("done");
  expect(await tones()).toBe(1);
  focus.mockReturnValue(true);
  playSound("done");
  focus.mockReturnValue(false);
  expect(await tones()).toBe(1);
  // It still goes back to rest.
  await pass(1_100);
  expect(made[0]!.state).toBe("suspended");
});

it("limits how often one sound repeats, without swallowing another", async () => {
  setSoundOn(true);
  await pass(1_100);
  for (let i = 0; i < 5; i += 1) playSound("snap");
  expect(await tones()).toBe(2);
  playSound("drop");
  expect(await tones()).toBe(3);
  await pass(100);
  playSound("snap");
  expect(await tones()).toBe(4);
});
