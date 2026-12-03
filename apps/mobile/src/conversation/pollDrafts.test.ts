import { describe, expect, it } from "vitest";
import { createPollDraftStore } from "./pollDrafts";

describe("createPollDraftStore", () => {
  it("keeps staged selections and custom text by key across row recycling, and drops empty or cleared entries", () => {
    const store = createPollDraftStore();
    expect(store.get("q-1")).toBeUndefined();

    store.set("q-1", { selection: { kind: "option", option: "Porto" }, otherText: "" });
    expect(store.get("q-1")).toEqual({
      selection: { kind: "option", option: "Porto" },
      otherText: "",
    });

    store.set("q-1", { selection: { kind: "other" }, otherText: "Faro by train" });
    store.set("q-2", { selection: { kind: "option", option: "19:52" }, otherText: "" });
    expect(store.get("q-1")).toEqual({
      selection: { kind: "other" },
      otherText: "Faro by train",
    });
    expect(store.get("q-2")).toEqual({
      selection: { kind: "option", option: "19:52" },
      otherText: "",
    });

    // Empty draft removes its key instead of accumulating stale entries.
    store.set("q-2", { selection: null, otherText: "" });
    expect(store.get("q-2")).toBeUndefined();

    store.clear("q-1");
    expect(store.get("q-1")).toBeUndefined();
  });
});
