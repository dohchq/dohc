import { describe, expect, it } from "vitest";
import {
  initialUpdateState,
  transition,
  type UpdateEvent,
  type UpdateState,
} from "./updateMachine";

function run(events: UpdateEvent[], from: UpdateState = initialUpdateState): UpdateState {
  return events.reduce(transition, from);
}

describe("updateMachine", () => {
  it("walks the full path: check → available → download → downloading → ready", () => {
    const checking = run([{ type: "check" }]);
    expect(checking).toMatchObject({ status: "checking", message: "Checking for updates…" });

    const available = transition(checking, { type: "available", version: "1.2.0" });
    expect(available).toEqual({
      status: "available",
      version: "1.2.0",
      message: "dohc 1.2.0 is available.",
    });

    const started = transition(available, { type: "download" });
    expect(started).toEqual({
      status: "downloading",
      version: "1.2.0",
      message: "Downloading update 1.2.0…",
    });

    const downloading = transition(started, { type: "progress", percent: 41.5 });
    expect(downloading).toEqual({
      status: "downloading",
      version: "1.2.0",
      percent: 41.5,
      message: "Downloading update 1.2.0, 42%",
    });

    const done = transition(downloading, { type: "downloaded", version: "1.2.0" });
    expect(done).toMatchObject({ status: "ready", version: "1.2.0" });
    expect(done.message).toMatch(/restart dohc/i);
  });

  it("keeps a downloaded update through errors and offline — installing it is local", () => {
    const ready = run([
      { type: "check" },
      { type: "available", version: "1.2.0" },
      { type: "download" },
      { type: "downloaded", version: "1.2.0" },
    ]);
    expect(transition(ready, { type: "error", message: "feed returned 500" })).toBe(ready);
    expect(transition(ready, { type: "offline" })).toBe(ready);
  });
});
