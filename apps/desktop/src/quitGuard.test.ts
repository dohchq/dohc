import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createExitRounds,
  createQuitGuard,
  createWorkspaceWindowRegistry,
  type ExitKind,
  type ExitRoundMessage,
} from "./quitGuard";

type Window = { id: number; destroyed: boolean };
const window = (id: number): Window => ({ id, destroyed: false });

function rounds(
  options: {
    windows?: Window[];
    confirmProceed?: (kind: ExitKind) => Promise<boolean>;
  } = {},
) {
  const windows = options.windows ?? [window(1), window(2)];
  const sent: Array<{ to: number; message: ExitRoundMessage }> = [];
  const confirmProceed = vi.fn(options.confirmProceed ?? (async () => false));
  const exits = createExitRounds<Window>({
    participants: () => windows.filter((entry) => !entry.destroyed),
    participantId: (entry) => entry.id,
    send: (entry, message) => {
      sent.push({ to: entry.id, message });
    },
    confirmProceed,
    timeoutMs: 1_000,
  });
  const requests = (to: number) =>
    sent
      .filter((entry) => entry.to === to && entry.message.kind === "request")
      .map((entry) => entry.message.roundId);
  const closings = (to: number) =>
    sent
      .filter((entry) => entry.to === to && entry.message.kind !== "request")
      .map((entry) => entry.message.kind);
  const settled = (outcome: Promise<unknown>) => {
    const state = { value: null as unknown };
    void outcome.then((value) => {
      state.value = value;
    });
    return state;
  };
  return { exits, windows, sent, requests, closings, confirmProceed, settled };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

// The exit round asks every workspace window, and proceeds only when every
// one is clear. The interesting cases are what happens when the windows
// disagree, answer late, come and go, or never answer.
describe("exit rounds", () => {
  it("asks every window and proceeds only when the last one clears", async () => {
    const r = rounds();
    const round = r.exits.begin("quit");
    expect(round.created).toBe(true);
    expect(r.requests(1)).toEqual([round.roundId]);
    expect(r.requests(2)).toEqual([round.roundId]);
    const state = r.settled(round.outcome);
    expect(r.exits.answer(1, round.roundId, "clear")).toBe(true);
    await Promise.resolve();
    expect(state.value, "a clear first responder must not carry the second window").toBeNull();
    r.exits.answer(2, round.roundId, "clear");
    await expect(round.outcome).resolves.toBe("proceed");
    expect(r.closings(1)).toEqual(["proceed"]);
    expect(r.closings(2)).toEqual(["proceed"]);
  });

  it("ignores a wrong sender and a stale round id", async () => {
    vi.useFakeTimers();
    const r = rounds({ windows: [window(1), window(2)] });
    const round = r.exits.begin("quit");
    expect(r.exits.answer(99, round.roundId, "clear")).toBe(false);
    expect(r.exits.answer(1, round.roundId + 1, "clear")).toBe(false);
    expect(r.exits.answer(2, round.roundId - 1, "cancel")).toBe(false);
    const state = r.settled(round.outcome);
    r.exits.answer(1, round.roundId, "clear");
    await vi.advanceTimersByTimeAsync(0);
    expect(state.value).toBeNull();
    r.exits.answer(2, round.roundId, "clear");
    await expect(round.outcome).resolves.toBe("proceed");
  });

  it("cancels the whole round when any window goes back, and tells the others", async () => {
    const r = rounds();
    const round = r.exits.begin("update");
    r.exits.answer(1, round.roundId, "clear");
    r.exits.answer(2, round.roundId, "cancel");
    await expect(round.outcome).resolves.toBe("cancelled");
    expect(r.closings(1)).toEqual(["cancelled"]);
    expect(r.closings(2)).toEqual(["cancelled"]);
    expect(r.exits.current()).toBeNull();
    expect(r.exits.answer(1, round.roundId, "clear")).toBe(false);
  });

  it("forces a quit or installs only on an explicit decision over the covered windows", async () => {
    vi.useFakeTimers();
    const quit = rounds({ confirmProceed: async () => true });
    const quitRound = quit.exits.begin("quit");
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(quitRound.outcome).resolves.toBe("forced");
    expect(quit.closings(1)).toEqual([]);

    const update = rounds({ confirmProceed: async () => true });
    const updateRound = update.exits.begin("update");
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(updateRound.outcome).resolves.toBe("proceed");
  });

  it("does not let a stale timeout decision cover a window enrolled while the dialog was up", async () => {
    vi.useFakeTimers();
    let decide!: (proceed: boolean) => void;
    const r = rounds({
      confirmProceed: () =>
        new Promise<boolean>((resolve) => {
          decide = resolve;
        }),
    });
    const round = r.exits.begin("quit");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(r.confirmProceed).toHaveBeenCalledOnce();
    const third = window(3);
    r.exits.enroll(third);
    decide(true);
    await vi.advanceTimersByTimeAsync(0);
    const state = r.settled(round.outcome);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.value, "the dialog never named the new window's work").toBeNull();
    // The new window answers clear for itself; the two the dialog covered
    // are decided by that dialog, and only they are forced.
    r.exits.answer(3, round.roundId, "clear");
    await expect(round.outcome).resolves.toBe("forced");
    expect(r.exits.takeForcedParticipants().map((entry) => entry.id)).toEqual([1, 2]);
    expect(r.closings(3)).toEqual(["proceed"]);
    expect(r.closings(1)).toEqual([]);
  });

  // On Windows the updater relaunches dohc after it quits only while the
  // latest round still approves the update.
});

describe("quit guard", () => {
  function makeGuard() {
    const ask = vi.fn();
    const quit = vi.fn();
    const forceQuit = vi.fn();
    return { guard: createQuitGuard({ ask, quit, forceQuit }), ask, quit, forceQuit };
  }
  function quitEvent() {
    const event = { prevented: false, preventDefault: () => undefined };
    event.preventDefault = () => {
      event.prevented = true;
    };
    return event;
  }

  it("intercepts the first quit and starts the round", () => {
    const { guard, ask, quit } = makeGuard();
    const event = quitEvent();
    expect(guard.beforeQuit(event)).toBe("asked");
    expect(event.prevented).toBe(true);
    expect(ask).toHaveBeenCalledOnce();
    expect(quit).not.toHaveBeenCalled();
  });

  it("forces only through the force path, and a held quit revokes any approval", () => {
    const { guard, quit, forceQuit, ask } = makeGuard();
    guard.beforeQuit(quitEvent());
    guard.force();
    expect(forceQuit).toHaveBeenCalledOnce();
    expect(quit).not.toHaveBeenCalled();
    expect(guard.beforeQuit(quitEvent())).toBe("proceed");
    guard.hold();
    const next = quitEvent();
    expect(guard.beforeQuit(next)).toBe("asked");
    expect(ask).toHaveBeenCalledTimes(2);
  });
});

// Which renderers answer for the quit. Not every window runs the workspace:
// the PDF export creates a hidden, preload-less one, and asking IT would
// answer nothing while the user sees the unresponsive dialog over drafts that
// were fully available.
describe("workspace window registry", () => {
  type FakeWindow = { id: string; destroyed: boolean; crashed?: boolean };

  it("answers with a tracked workspace window, never another live window", () => {
    const registry = createWorkspaceWindowRegistry<FakeWindow>(
      (entry) => entry.destroyed,
      (entry) => entry.crashed === true,
    );
    const workspace: FakeWindow = { id: "workspace", destroyed: false };
    const pdfExport: FakeWindow = { id: "pdf-export", destroyed: false };
    registry.track(workspace);
    expect(registry.live()).toBe(workspace);
    expect(registry.live()).not.toBe(pdfExport);
  });
});
