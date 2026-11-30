// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GUESTS } from "./demoCollection";

const operation = (kind: string) =>
  GUESTS.description.operations.find((each) => each.kind === kind)!.operationId;
const field = (name: string) =>
  GUESTS.description.tables[0]!.fields.find((each) => each.name === name)!.fieldId;
const PAID = field("Paid");

// Each test loads the store fresh, as a new visit does.
async function freshStore() {
  vi.resetModules();
  return import("./demoStore");
}

beforeEach(() => localStorage.clear());

describe("demo store", () => {
  it("lands a paid deposit with its History row and the automation's post in bookings", async () => {
    const store = await freshStore();
    const priya = store
      .getDemoState()
      .records[GUESTS.path]!.find((record) => record.values[field("Name")] === "Priya")!;
    const reply = store.invokeDemoCollection(
      GUESTS.path,
      operation("edit"),
      { id: priya.id, expectedVersion: priya.version, values: { [PAID]: true } },
      { app: "Trip planner", receipt: "trip-planner:key-1" },
    );
    expect(reply).toMatchObject({ revision: 2, replayed: false });
    const state = store.getDemoState();
    const bookings = state.chat.channels.find((channel) => channel.name === "bookings")!;
    const posted = state.chat.messages.at(-1)!;
    expect(posted.body).toBe("Priya paid the deposit.");
    expect(state.chat.threads.find((thread) => thread.id === posted.threadId)!.channelId).toBe(
      bookings.id,
    );
    expect(state.history.at(-1)).toMatchObject({
      kind: "collection",
      change: { revision: 2, by: { kind: "person", app: "Trip planner" } },
    });
  });

  it("answers a retried write from its receipt and changes nothing twice", async () => {
    const store = await freshStore();
    const mei = store.getDemoState().records[GUESTS.path]!.at(-1)!;
    const input = { id: mei.id, expectedVersion: mei.version, values: { [PAID]: true } };
    const first = store.invokeDemoCollection(GUESTS.path, operation("edit"), input, {
      receipt: "app:key",
    });
    const messages = store.getDemoState().chat.messages.length;
    const again = store.invokeDemoCollection(GUESTS.path, operation("edit"), input, {
      receipt: "app:key",
    });
    expect(again).toEqual({ ...first, replayed: true });
    expect(store.getDemoState().chat.messages.length).toBe(messages);
    expect(() =>
      store.invokeDemoCollection(
        GUESTS.path,
        operation("edit"),
        { ...input, values: { [PAID]: false } },
        { receipt: "app:key" },
      ),
    ).toThrow("This app used one write key for two different writes.");
  });

  it("keeps the workspace for the next visit, and a read writes nothing", async () => {
    const store = await freshStore();
    store.commitDemo((state) => ({ ...state, folders: ["Packing"] }));
    const listener = vi.fn();
    const next = await freshStore();
    next.subscribeDemo(listener);
    expect(next.getDemoState().folders).toEqual(["Packing"]);
    next.invokeDemoCollection(GUESTS.path, operation("read"), { limit: 5 });
    expect(listener).not.toHaveBeenCalled();
  });

  it("keeps this tab's changes once the browser stops saving them", async () => {
    const store = await freshStore();
    store.getDemoState();
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
    try {
      store.commitDemo((state) => ({ ...state, folders: ["Packing"] }));
      store.commitDemo((state) => ({ ...state, folders: [...state.folders, "Tickets"] }));
      window.dispatchEvent(new StorageEvent("storage", { key: "dohc-demo-workspace" }));
      expect(store.demoStorePersists()).toBe(false);
      expect(store.getDemoState().folders).toEqual(["Packing", "Tickets"]);
    } finally {
      setItem.mockRestore();
    }
    // Another tab saves; this tab's next change leaves that save alone.
    localStorage.setItem("dohc-demo-workspace", "another tab's workspace");
    store.commitDemo((state) => ({ ...state, folders: [...state.folders, "Maps"] }));
    expect(localStorage.getItem("dohc-demo-workspace")).toBe("another tab's workspace");
    expect(store.getDemoState().folders).toEqual(["Packing", "Tickets", "Maps"]);
  });

  it("tells lisbon-trip when a booking moves to Booked", async () => {
    const store = await freshStore();
    const { BOOKINGS, demoFieldId, demoOperationId } = await import("./demoCollection");
    const regaleira = store
      .getDemoState()
      .records[BOOKINGS.path]!.find(
        (record) => record.values[demoFieldId(BOOKINGS, "What")] === "Quinta da Regaleira",
      )!;
    store.invokeDemoCollection(BOOKINGS.path, demoOperationId(BOOKINGS, "edit"), {
      id: regaleira.id,
      expectedVersion: regaleira.version,
      values: { [demoFieldId(BOOKINGS, "Status")]: "Booked" },
    });
    const { chat } = store.getDemoState();
    const posted = chat.messages.at(-1)!;
    expect(posted.body).toBe("Quinta da Regaleira is booked.");
    const thread = chat.threads.find((each) => each.id === posted.threadId)!;
    expect(chat.channels.find((each) => each.id === thread.channelId)!.name).toBe("lisbon-trip");
  });

  it("plays each teammate moment once, and skips one the visitor got to first", async () => {
    const store = await freshStore();
    const { DEMO_MOMENTS } = await import("./demoScript");
    const { BOOKINGS, demoFieldId } = await import("./demoCollection");
    const STATUS = demoFieldId(BOOKINGS, "Status");
    // The visitor books the cottage before Priya does.
    store.commitDemo((state) => ({
      ...state,
      records: {
        ...state.records,
        [BOOKINGS.path]: state.records[BOOKINGS.path]!.map((record) =>
          record.values[demoFieldId(BOOKINGS, "What")] === "Sintra cottage, 1 night"
            ? { ...record, values: { ...record.values, [STATUS]: "Paid" } }
            : record,
        ),
      },
    }));
    const messages = () => store.getDemoState().chat.messages.map((each) => each.body);
    for (const [index, moment] of DEMO_MOMENTS.entries()) {
      store.playDemoMoment(index, moment);
      store.playDemoMoment(index, moment);
    }
    const state = store.getDemoState();
    expect(state.momentsPlayed).toBe(DEMO_MOMENTS.length);
    expect(messages()).not.toContain("Sintra cottage, 1 night is booked.");
    expect(messages().filter((body) => body.startsWith("Booked! Sunday train"))).toHaveLength(1);
    expect(state.pages["Days/Sintra train.md"]).toContain("08:41");
    expect(state.pages["Days/Day 2 - Sintra.md"]).toContain("[[Sintra train]]");
    expect(messages().at(-1)).toContain("@[Days/Sintra train.md]");
  });

  it("leaves a Day 2 that no longer plans the train alone", async () => {
    const store = await freshStore();
    const { DEMO_MOMENTS } = await import("./demoScript");
    const DAY_2 = "Days/Day 2 - Sintra.md";
    store.commitDemo((state) => ({
      ...state,
      pages: {
        ...state.pages,
        [DAY_2]: state.pages[DAY_2]!.replace(
          "Train from Rossio, 40 minutes.",
          "We are driving to Sintra.",
        ),
      },
    }));
    const driving = store.getDemoState().pages[DAY_2];
    for (const [index, moment] of DEMO_MOMENTS.entries()) store.playDemoMoment(index, moment);
    const state = store.getDemoState();
    expect(state.pages[DAY_2]).toBe(driving);
    expect(state.chat.messages.at(-1)!.body).not.toContain("linked from Day 2");
  });

  it("leaves a note the visitor wrote on Mei's row alone", async () => {
    const store = await freshStore();
    const { DEMO_MOMENTS } = await import("./demoScript");
    const NOTE = field("Note");
    const mei = store.getDemoState().records[GUESTS.path]!.at(-1)!;
    store.invokeDemoCollection(GUESTS.path, operation("edit"), {
      id: mei.id,
      expectedVersion: mei.version,
      values: { [NOTE]: "Needs a quiet room" },
    });
    store.playDemoMoment(0, DEMO_MOMENTS[0]!);
    expect(store.getDemoState().records[GUESTS.path]!.at(-1)!.values[NOTE]).toBe(
      "Needs a quiet room",
    );
  });

  it("settles quick writes to one page into one History moment", async () => {
    const store = await freshStore();
    const before = store.getDemoState().history.length;
    for (let keystroke = 0; keystroke < 3; keystroke += 1)
      store.commitDemo((state) => store.withFileMoment(state, "Budget.md", "write"));
    store.commitDemo((state) => store.withFileMoment(state, "Trip plan.md", "write"));
    expect(store.getDemoState().history.length).toBe(before + 2);
  });
});
