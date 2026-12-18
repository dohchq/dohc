import { CollectionsRefusalError } from "../workspaces/collectionsHolder";
import {
  RelayUnauthorizedError,
  RelayUnreachableError,
  ShareUnavailableError,
} from "@dohc/workspace-contracts/relay";
import { readFileSync } from "node:fs";
import { PersistentRuntimeError } from "@dohc/app-backend-runtime/persistent";
import { DatasetReopenWaitError } from "@dohc/app-backend-runtime/supervisor";
import { DaemonRefusalError, type DaemonErrorCode } from "@dohc/workspace-engine-client";
import { EngineWorkspaceFolderTimeoutError } from "@dohc/workspace-engine-client/daemon";
import { describe, expect, it } from "vitest";
import {
  collectionsRefusalError,
  ERROR_WORDS,
  isTransientPeekReadError,
  peekVersionMismatchError,
  ipcWireError,
  readCollectionsRefusal,
  readError,
  withErrorWords,
} from "./errorWords";

// What the renderer receives when a main-process handler rejects: Electron
// sends `error.toString()` and prefixes the channel.
function acrossIpc(error: unknown, channel = "desktop:list-workspace-versions"): Error {
  return new Error(`Error invoking remote method '${channel}': ${String(ipcWireError(error))}`);
}

function refusal(code: DaemonErrorCode, message: string): DaemonRefusalError {
  return new DaemonRefusalError({ code, message, retry: "no" }, null);
}

// The engine's own list: every `ErrorCode` arm of `as_str`.
const engineCodes = [
  ...readFileSync(
    new URL("../../../../crates/dohc-engine-protocol/src/error.rs", import.meta.url),
    "utf8",
  ).matchAll(/ErrorCode::\w+ => "([A-Z_]+)"/g),
].map((match) => match[1]!);

describe("error words", () => {
  it("has words, or the caller's words by decision, for every code the engine refuses with", () => {
    expect(engineCodes.length).toBeGreaterThan(30);
    const refusals = ERROR_WORDS.DaemonRefusalError!;
    expect(engineCodes.filter((code) => !Object.hasOwn(refusals, code))).toEqual([]);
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

it("classifies transient peek read errors separately from permanent refusals and missing targets", () => {
  const across = (error: Error) => acrossIpc(error, "desktop:read-workspace-text");
  for (const transient of [
    across(refusal("OVERLOADED", "engine-store-busy")),
    across(refusal("DEADLINE_EXCEEDED", "request timed out")),
    across(refusal("INVALID_PARAMS", "file-locked")),
    across(refusal("INVALID_PARAMS", "Workspace is still updating. Try again.")),
    across(new EngineWorkspaceFolderTimeoutError("workspace-1", 2_000)),
    across(
      new PersistentRuntimeError("worker_deadline", "The dataset worker exceeded its deadline."),
    ),
    across(new DatasetReopenWaitError(500)),
    across(new RelayUnreachableError("https://sync.example.test")),
    across(Object.assign(new Error("Daemon restarting"), { name: "EngineDaemonUnavailableError" })),
    across(Object.assign(new Error("EBUSY: busy"), { code: "EBUSY" })),
    across(new Error("The workspace engine is not running.")),
    across(new Error("network request failed")),
    across(new Error("This file changed while dohc was reading it. Try again.")),
    across(new Error("dohc could not confirm this is the same file. Try again.")),
  ]) {
    expect(isTransientPeekReadError(transient), transient.message).toBe(true);
  }

  for (const permanent of [
    across(peekVersionMismatchError()),
    across(refusal("FORBIDDEN", "denied")),
    across(refusal("INVALID_PARAMS", "missing")),
    across(new RelayUnauthorizedError("https://sync.example.test")),
    across(new ShareUnavailableError("https://sync.example.test")),
    across(new CollectionsRefusalError({ kind: "unclaimed" })),
    across(
      Object.assign(new Error("Rust engine binary not found"), {
        name: "EngineDaemonUnavailableError",
      }),
    ),
    across(Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" })),
    across(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })),
    across(new Error("Outside shared scope.")),
    across(new Error("This file does not exist.")),
    across(new Error("Something unexpected happened.")),
  ]) {
    expect(isTransientPeekReadError(permanent), permanent.message).toBe(false);
  }
});
