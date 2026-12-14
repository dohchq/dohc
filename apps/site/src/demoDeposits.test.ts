// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
});

// A fresh demo workspace, as a first visit finds it.
async function freshDemo() {
  const store = await import("./demoStore");
  const collection = await import("./demoCollection");
  const { DEMO_MOMENTS } = await import("./demoScript");
  const { GUESTS, demoFieldId, demoOperationId } = collection;
  const paidOf = (state: ReturnType<typeof store.getDemoState>) =>
    Object.fromEntries(
      (state.records[GUESTS.path] ?? []).map((record) => [
        record.values[demoFieldId(GUESTS, "Name")],
        record.values[demoFieldId(GUESTS, "Paid")],
      ]),
    );
  const tick = (paid: boolean, name = "Priya") => {
    const guest = store
      .getDemoState()
      .records[GUESTS.path]!.find((record) => record.values[demoFieldId(GUESTS, "Name")] === name)!;
    store.invokeDemoCollection(
      GUESTS.path,
      demoOperationId(GUESTS, "edit"),
      {
        id: guest.id,
        expectedVersion: guest.version,
        values: { [demoFieldId(GUESTS, "Paid")]: paid },
      },
      { app: "Trip planner", receipt: `trip-planner:${guest.id}:${guest.version}` },
    );
  };
  return { store, GUESTS, firstMoment: DEMO_MOMENTS[0]!, paidOf, tick };
}

describe("Trip planner deposits", () => {
  it("shows Mei's deposit in Guests, History and the bookings chat without paying for Priya", async () => {
    const { store, firstMoment, paidOf } = await freshDemo();
    const before = store.getDemoState();
    const state = firstMoment(before)!;
    expect(paidOf(state)).toEqual({ ...paidOf(before), Mei: true });
    const change = state.history.at(-1);
    expect(change?.kind === "collection" && change.change.by).toEqual({
      kind: "person",
      name: "Mei",
    });
    expect(state.chat.messages.some((message) => message.body === "Mei paid the deposit.")).toBe(
      true,
    );
  });

  it("leaves Mei's deposit alone after the visitor changes it back", async () => {
    const { store, firstMoment, tick } = await freshDemo();
    tick(true, "Mei");
    tick(false, "Mei");
    expect(firstMoment(store.getDemoState())).toBeNull();
  });

  it("records the visitor's payment in Guests and credits the booking post to the automation", async () => {
    const { store, GUESTS, paidOf, tick } = await freshDemo();
    tick(true);
    const state = store.getDemoState();
    // Guests, the list the table shows, holds the tick.
    expect(paidOf(state).Priya).toBe(true);
    const change = state.history.at(-1);
    expect(change?.kind === "collection" && change.name).toBe(GUESTS.description.name);
    expect(change?.kind === "collection" && change.change.by).toEqual({
      kind: "person",
      name: "You",
      app: "Trip planner",
    });
    const post = state.chat.messages.at(-1)!;
    expect(post.body).toBe("Priya paid the deposit.");
    expect(post.author).toMatchObject({ automation: "Tell bookings about a deposit" });
  });

  it("keeps the tick after a reload, as a returning visitor saved it", async () => {
    const { tick, paidOf } = await freshDemo();
    tick(true);
    vi.resetModules();
    const { getDemoState } = await import("./demoStore");
    expect(paidOf(getDemoState()).Priya).toBe(true);
  });
});
