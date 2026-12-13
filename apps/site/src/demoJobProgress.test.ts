// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { nextJobSeen } from "./demoJobProgress";

const PLANNER = "site:trip-planner";
const GUESTS_TAB = "collection:guests";
const views = [PLANNER, GUESTS_TAB];

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
});

// A fresh demo workspace, as a first visit finds it.
async function freshDemo() {
  const store = await import("./demoStore");
  const collection = await import("./demoCollection");
  const job = await import("./demoJobProgress");
  const { DEMO_MOMENTS } = await import("./demoScript");
  const { GUESTS, demoFieldId, demoOperationId } = collection;
  const paidOf = (state: ReturnType<typeof store.getDemoState>) =>
    Object.fromEntries(
      (state.records[GUESTS.path] ?? []).map((record) => [
        record.values[demoFieldId(GUESTS, "Name")],
        record.values[demoFieldId(GUESTS, "Paid")],
      ]),
    );
  const tick = (paid: boolean) => {
    const priya = store
      .getDemoState()
      .records[GUESTS.path]!.find(
        (record) => record.values[demoFieldId(GUESTS, "Name")] === job.JOB_GUEST,
      )!;
    store.invokeDemoCollection(
      GUESTS.path,
      demoOperationId(GUESTS, "edit"),
      {
        id: priya.id,
        expectedVersion: priya.version,
        values: { [demoFieldId(GUESTS, "Paid")]: paid },
      },
      { app: "Trip planner", receipt: `trip-planner:${priya.version}` },
    );
  };
  return { store, job, GUESTS, DEMO_MOMENTS, paidOf, tick };
}

describe("the visitor's first job", () => {
  it("is never done by the pretend collaborators", async () => {
    const { store, job, DEMO_MOMENTS, paidOf } = await freshDemo();
    const before = store.getDemoState();
    expect(job.jobGuestPaid(before)).toBe(false);
    let state = before;
    for (const moment of DEMO_MOMENTS) state = moment(state) ?? state;
    // Every moment played, and no one else ticked a Paid box.
    expect(state.chat.messages.length).toBeGreaterThan(before.chat.messages.length);
    expect(paidOf(state)).toEqual(paidOf(before));
    expect(job.jobGuestPaid(state)).toBe(false);
  });

  it("counts the visitor's tick in Trip planner, shows it in Guests and credits the automation's post to the automation", async () => {
    const { store, job, GUESTS, paidOf, tick } = await freshDemo();
    tick(true);
    const state = store.getDemoState();
    expect(job.jobGuestPaid(state)).toBe(true);
    // Guests, the list the table shows, holds the tick.
    expect(paidOf(state)[job.JOB_GUEST]).toBe(true);
    const change = state.history.at(-1);
    expect(change?.kind === "collection" && change.name).toBe(GUESTS.description.name);
    expect(change?.kind === "collection" && change.change.by).toEqual({
      kind: "person",
      name: "You",
      app: "Trip planner",
    });
    const post = state.chat.messages.at(-1)!;
    expect(post.body).toBe(`${job.JOB_GUEST} paid the deposit.`);
    expect(post.author).toMatchObject({ automation: "Tell bookings about a deposit" });
  });

  it("keeps the tick after a reload, as a returning visitor saved it", async () => {
    const { tick } = await freshDemo();
    tick(true);
    vi.resetModules();
    const { getDemoState } = await import("./demoStore");
    const { jobGuestPaid } = await import("./demoJobProgress");
    expect(jobGuestPaid(getDemoState())).toBe(true);
  });

  it("says when Priya is gone, so the job never claims a tick it cannot find", async () => {
    const { store, job, GUESTS } = await freshDemo();
    const state = store.getDemoState();
    const without = {
      ...state,
      records: {
        ...state.records,
        [GUESTS.path]: state.records[GUESTS.path]!.filter(
          (record) => !Object.values(record.values).includes(job.JOB_GUEST),
        ),
      },
    };
    expect(job.jobGuestPaid(without)).toBeNull();
  });

  it("does not count an already-paid traveler renamed to Priya", async () => {
    const { store, job, GUESTS } = await freshDemo();
    const { demoFieldId } = await import("./demoCollection");
    const name = demoFieldId(GUESTS, "Name");
    const state = store.getDemoState();
    const namesakes = state.records[GUESTS.path]!.map((row) =>
      row.values[name] === "Sam" ? { ...row, values: { ...row.values, [name]: "Priya" } } : row,
    );
    expect(
      job.jobGuestPaid({ ...state, records: { ...state.records, [GUESTS.path]: namesakes } }),
    ).toBeNull();
    const original = state.records[GUESTS.path]!.find((row) => row.values[name] === "Priya")!;
    const replacement = namesakes.filter((row) => row.id !== original.id);
    expect(
      job.jobGuestPaid({ ...state, records: { ...state.records, [GUESTS.path]: replacement } }),
    ).toBeNull();
  });
});

describe("nextJobSeen", () => {
  const at = (activeTab: string | null, historyOpen = false, paid = true) => ({
    paid,
    activeTab,
    historyOpen,
    views,
  });

  it("asks for the view the tick did not happen in, then History", () => {
    let seen = nextJobSeen(null, at(PLANNER));
    expect(seen).toEqual({ tickedIn: PLANNER, sawOtherView: false, sawHistory: false });
    seen = nextJobSeen(seen, at("Trip plan.md"));
    expect(seen?.sawOtherView).toBe(false);
    seen = nextJobSeen(seen, at(GUESTS_TAB));
    expect(seen?.sawOtherView).toBe(true);
    seen = nextJobSeen(seen, at(PLANNER, true));
    expect(seen).toEqual({ tickedIn: PLANNER, sawOtherView: true, sawHistory: true });
  });

  it("takes Trip planner as the other view after a tick in the Guests table", () => {
    let seen = nextJobSeen(null, at(GUESTS_TAB));
    seen = nextJobSeen(seen, at(GUESTS_TAB));
    expect(seen?.sawOtherView).toBe(false);
    expect(nextJobSeen(seen, at(PLANNER))?.sawOtherView).toBe(true);
  });

  it("starts over when the tick is taken back, and keeps nothing before it", () => {
    expect(nextJobSeen(null, at(GUESTS_TAB, true, false))).toBeNull();
    const seen = nextJobSeen(nextJobSeen(null, at(PLANNER)), at(GUESTS_TAB, true));
    expect(nextJobSeen(seen, at(GUESTS_TAB, true, false))).toBeNull();
  });

  it("returns the same object when nothing new was seen", () => {
    const seen = nextJobSeen(null, at(PLANNER));
    expect(nextJobSeen(seen, at(PLANNER))).toBe(seen);
  });
});
