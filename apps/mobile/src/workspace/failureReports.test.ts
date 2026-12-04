import { describe, expect, it } from "vitest";
import { failureStep, instanceFailureState, type Cover, type Reported } from "./failureReports";

const none: Reported = { instance: 1, failures: 0 };
const busy = (failures: number) => ({ problem: "server-busy" as const, failures });
const fine = (failures: number) => ({ problem: null, failures });

describe("reporting a failure", () => {
  it("reports each new failure of a store once, and takes it back at a success", () => {
    const first = failureStep(none, 1, busy(1));
    expect(first).toEqual({ reported: { instance: 1, failures: 1 }, show: true, takeBack: false });
    expect(failureStep(first.reported, 1, busy(1)).show).toBe(false);
    expect(failureStep(first.reported, 1, busy(2)).show).toBe(true);
    expect(failureStep(first.reported, 1, fine(1))).toMatchObject({ show: false, takeBack: true });
  });

  it("counts a new store's failures from none, so its first is reported", () => {
    const old = failureStep(none, 1, busy(1)).reported;
    expect(failureStep(old, 2, busy(1))).toEqual({
      reported: { instance: 2, failures: 1 },
      show: true,
      takeBack: true,
    });
  });

  it("takes back the last store's report when a new store has nothing to report yet", () => {
    const old = failureStep(none, 1, busy(3)).reported;
    expect(failureStep(old, 2, fine(0))).toEqual({
      reported: { instance: 2, failures: 0 },
      show: false,
      takeBack: true,
    });
    expect(failureStep({ instance: 2, failures: 0 }, 2, fine(0)).takeBack).toBe(false);
  });

  it("drops a previous store's failure state before reset runs so the next store's first failure still shows", () => {
    const first = { instance: 1, problem: "refused" as const, failures: 1 };
    const reported = failureStep(none, 1, instanceFailureState(first, 1)).reported;
    const switched = failureStep(reported, 2, instanceFailureState(first, 2));
    expect(switched).toEqual({
      reported: { instance: 2, failures: 0 },
      show: false,
      takeBack: true,
    });
    const next = { instance: 2, problem: "offline" as const, failures: 1 };
    expect(failureStep(switched.reported, 2, instanceFailureState(next, 2))).toEqual({
      reported: { instance: 2, failures: 1 },
      show: true,
      takeBack: false,
    });
  });
});

describe("a background read's offline failure", () => {
  const offline = (failures: number, loading = false) => ({
    problem: "offline" as const,
    failures,
    loading,
  });
  const cover = (reach: Cover["reach"], drop = "1.0"): Cover => ({ reach, drop });

  it("is taken back and counted unshown under the band, so the band leaving replays nothing", () => {
    const shown = failureStep(none, 1, offline(1), cover("answering"));
    expect(shown.show).toBe(true);
    const banded = failureStep(shown.reported, 1, offline(2), cover("offline"));
    expect(banded).toMatchObject({ show: false, takeBack: true, reported: { failures: 2 } });
    expect(failureStep(banded.reported, 1, offline(2), cover("answering")).show).toBe(false);
  });

  it("is held while the store probes, and shows as its own failure when the store answers", () => {
    const held = failureStep(none, 1, offline(1), cover("probing"));
    expect(held).toMatchObject({ show: false, takeBack: false, reported: { failures: 0 } });
    expect(failureStep(held.reported, 1, offline(1), cover("answering")).show).toBe(true);
  });

  it("is dropped, never shown, when a pause or stop ends the probe", () => {
    const held = failureStep(none, 1, offline(1), cover("probing", "1.0"));
    expect(held.show).toBe(false);
    const dropped = failureStep(held.reported, 1, offline(1), cover("answering", "1.1"));
    expect(dropped).toMatchObject({ show: false, reported: { failures: 1 } });
    expect(failureStep(dropped.reported, 1, offline(1), cover("answering", "1.1")).show).toBe(
      false,
    );
  });

  it("waits for a read again under way when the probe ends, and shows nothing if it answers", () => {
    const held = failureStep(none, 1, offline(1), cover("probing"));
    expect(held.show).toBe(false);
    const reading = failureStep(held.reported, 1, offline(1, true), cover("answering"));
    expect(reading.show).toBe(false);
    const answered = failureStep(reading.reported, 1, fine(1), cover("answering"));
    expect(answered.show).toBe(false);
  });

  it("from another store asks the workspace store to probe once, then shows if the probe answers", () => {
    const store = (reach: Cover["reach"]): Cover => ({ ...cover(reach), suspect: () => true });
    const asked = failureStep(none, 1, offline(1), store("answering"));
    expect(asked).toMatchObject({ show: false, probe: true, reported: { failures: 0 } });
    expect(failureStep(asked.reported, 1, offline(1), store("answering")).show).toBe(true);
    const held = failureStep(asked.reported, 1, offline(1), store("probing"));
    expect(held).toMatchObject({ show: false });
    const shown = failureStep(held.reported, 1, offline(1), store("answering"));
    expect(shown).toMatchObject({ show: true });
    expect(shown.probe).toBeUndefined();
    expect(failureStep(asked.reported, 1, offline(1), store("offline")).show).toBe(false);
  });

  it("from another store, during a probe it didn't ask for, shows when that probe answers", () => {
    const store = (reach: Cover["reach"]): Cover => ({ ...cover(reach), suspect: () => true });
    const held = failureStep(none, 1, offline(1), store("probing"));
    expect(held).toMatchObject({ show: false });
    const shown = failureStep(held.reported, 1, offline(1), store("answering"));
    expect(shown).toMatchObject({ show: true });
    expect(shown.probe).toBeUndefined();
  });

  it("leaves other problems, and reads without a cover, reported as before", () => {
    expect(failureStep(none, 1, busy(1), cover("offline")).show).toBe(true);
    expect(failureStep(none, 1, offline(1), null).show).toBe(true);
  });
});
