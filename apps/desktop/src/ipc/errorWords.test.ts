import { liveStopError, readLiveStopRefusal } from "./liveEditingStop";
import { CollectionsRefusalError } from "../workspaces/collectionsHolder";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  actionRefusedError,
  collectionsRefusalError,
  ERROR_WORDS,
  ipcWireError,
  isActionRefused,
  isUnanswered,
  readCollectionsRefusal,
  readError,
  withErrorWords,
} from "./errorWords";

// What the renderer receives when a main-process handler rejects: Electron
// sends `error.toString()` and prefixes the channel.
function acrossIpc(error: unknown, channel = "desktop:list-workspace-versions"): Error {
  return new Error(`Error invoking remote method '${channel}': ${String(ipcWireError(error))}`);
}

// The engine's own list: every `ErrorCode` arm of `as_str`.
const engineCodes = [
  ...readFileSync(
    new URL("../../../../crates/dohc-engine-protocol/src/error.rs", import.meta.url),
    "utf8",
  ).matchAll(/ErrorCode::\w+ => "([A-Z_]+)"/g),
].map((match) => match[1]!);

describe("error words", () => {
  it("keeps Stop details in main and sends the reason and server state to the window", () => {
    const refusal = { code: "host-not-loaded", sessionHost: "starting" } as const;
    const error = liveStopError(refusal);
    expect(readLiveStopRefusal(error)).toEqual(refusal);
    const received = acrossIpc(error);
    expect(readError(received).words).toBe(error.message);
    expect(error.message).toMatch(/^Live editing did not stop\..*Server: starting$/);
    expect(received.message).not.toContain("LiveStopRefusal");
  });

  it("has words, or the caller's words by decision, for every code the engine refuses with", () => {
    expect(engineCodes.length).toBeGreaterThan(30);
    const refusals = ERROR_WORDS.DaemonRefusalError!;
    expect(engineCodes.filter((code) => !Object.hasOwn(refusals, code))).toEqual([]);
  });

  it("explains what a pending upload needs before an action can finish", () => {
    const error = Object.assign(new Error("relay-large-files-unsupported"), {
      name: "DaemonRefusalError",
      wireCode: "RELAY_METHOD_NOT_ALLOWED",
    });
    expect(readError(acrossIpc(error)).words).toContain("allow files over 10 MB");
  });

  it("tells a refused action from one that failed after crossing IPC", () => {
    const refused = acrossIpc(actionRefusedError("You need Edit access."));
    expect(isActionRefused(refused)).toBe(true);
    expect(readError(refused).words).toBe("You need Edit access.");
    expect(isActionRefused(acrossIpc(new Error("You need Edit access.")))).toBe(false);
  });

  it("carries a refusal to use the Collections here across IPC, with its kind, its words and the computer that keeps them", () => {
    const elsewhere = new CollectionsRefusalError({
      kind: "elsewhere",
      computer: { installId: "install-laptop", label: "Laptop" },
      sameName: false,
    });
    expect(String(ipcWireError(elsewhere))).toBe(
      `CollectionsRefusalError [collections-elsewhere] [computer=Laptop]: ${elsewhere.message}`,
    );
    expect(readCollectionsRefusal(acrossIpc(elsewhere, "desktop:dataset"))).toEqual({
      kind: "elsewhere",
      words: elsewhere.message,
      computer: "Laptop",
    });
    const studio = new CollectionsRefusalError({
      kind: "elsewhere",
      computer: { installId: "install-studio", label: "Sam's Studio [2]" },
      sameName: false,
    });
    expect(readCollectionsRefusal(acrossIpc(studio, "desktop:dataset"))).toEqual({
      kind: "elsewhere",
      words: studio.message,
      computer: "Sam's Studio [2]",
    });
    for (const wire of ["", " [computer=%ZZ]"]) {
      expect(
        readCollectionsRefusal(
          `Error invoking remote method 'desktop:dataset': CollectionsRefusalError [collections-elsewhere]${wire}: ${elsewhere.message}`,
        ),
      ).toEqual({ kind: "elsewhere", words: elsewhere.message, computer: null });
    }
    const unclaimed = {
      kind: "unclaimed",
      words: new CollectionsRefusalError({ kind: "unclaimed" }).message,
    } as const;
    expect(
      readCollectionsRefusal(
        acrossIpc(new CollectionsRefusalError({ kind: "unclaimed" }), "desktop:dataset"),
      ),
    ).toEqual(unclaimed);
    for (const [returned, thrown] of [
      [unclaimed, new CollectionsRefusalError({ kind: "unclaimed" })],
      [
        { kind: "joined", words: new CollectionsRefusalError({ kind: "joined" }).message },
        new CollectionsRefusalError({ kind: "joined" }),
      ],
      [{ kind: "elsewhere", words: elsewhere.message, computer: "Laptop" }, elsewhere],
    ] as const) {
      expect(readError(collectionsRefusalError(returned))).toEqual(
        readError(acrossIpc(thrown, "desktop:dataset")),
      );
      expect(readCollectionsRefusal(collectionsRefusalError(returned))).toEqual(returned);
    }
    expect(
      withErrorWords("Could not read Collections.", acrossIpc(elsewhere, "desktop:dataset")),
    ).toBe(`Could not read Collections. ${elsewhere.message}`);
    expect(
      readCollectionsRefusal(acrossIpc(new Error(elsewhere.message), "desktop:dataset")),
    ).toBeNull();
    expect(
      readCollectionsRefusal(
        acrossIpc(
          Object.assign(new Error("x"), {
            name: "CollectionsRefusalError",
            code: "collections-other",
          }),
        ),
      ),
    ).toBeNull();
  });
});

it.each<[string, Error, boolean]>([
  ["an engine that is not running", new Error("The workspace engine is not running."), true],
  ["a lost connection", new TypeError("fetch failed"), true],
  ["a server fault", new Error("Moving a widget failed (503)."), true],
  ["a relay that went quiet", named("RelayUnreachableError", "No answer."), true],
  ["an automation's computer", Object.assign(new Error("Busy."), { code: "engine" }), true],
  ["a file name that sounds like one", new Error("network.md could not be saved."), false],
  ["a large file they left out", named("LargeFileDeclinedError", "a.mov was not added."), true],
  ["a full disk", Object.assign(new Error("no space left"), { code: "ENOSPC" }), false],
  ["a rule", actionRefusedError("You cannot move this."), false],
])("tells no answer from a no: %s", (_, error, unanswered) => {
  expect(isUnanswered(error)).toBe(unanswered);
  expect(isUnanswered(acrossIpc(error))).toBe(unanswered);
});

function named(name: string, message: string): Error {
  return Object.assign(new Error(message), { name });
}
