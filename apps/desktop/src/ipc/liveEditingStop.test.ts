import { describe, expect, it } from "vitest";
import { RELAY_ERROR_MESSAGES } from "../../../../services/sync-relay/src/errors";
import {
  liveStopHostCopy,
  liveStopMessage,
  readLiveStopRefusal,
  liveStopRelayError,
  liveStopAction,
} from "./liveEditingStop";
import { HOST_STOP_CASES } from "../testing/liveStopHost.test-helper";

describe("session-host Stop contract", () => {
  it.each(HOST_STOP_CASES)(
    "keeps the relay and desktop contract equal for %s (%s)",
    (code, sessionHost, words, action) => {
      const relay = (RELAY_ERROR_MESSAGES as Readonly<Record<string, string>>)[code];
      expect(relay?.replaceAll("{path}", "old/plan.md")).toBe(words);
      expect(
        liveStopHostCopy(code, sessionHost, code === "host-moved" ? "old/plan.md" : undefined),
      ).toBe(`${words}\nServer: ${sessionHost}`);
      const refusal = {
        code,
        sessionHost,
        ...(code === "host-moved" ? { path: "old/plan.md" } : {}),
      };
      for (const canResume of [false, true]) {
        expect(liveStopAction(refusal, { canResume })).toBe(action);
        expect(liveStopMessage(refusal, { canResume })).toBe(words);
      }
    },
  );
  it("does not infer a session-host code from server prose", () => {
    expect(readLiveStopRefusal(new Error(HOST_STOP_CASES[5][2]))).toBeNull();
  });
});

it("drops a moved sessionHost whose path disagrees with the answer", () => {
  expect(
    liveStopHostCopy(
      "host-moved",
      "running without this document (moved from wrong.md)",
      "old/plan.md",
    ),
  ).not.toContain("Server:");
});

it("does not read a host refusal's shared prefix as edits-pending", () => {
  expect(readLiveStopRefusal(new Error("Live editing did not stop."))).toBeNull();
  expect(
    readLiveStopRefusal(
      new Error(
        "Live editing did not stop. Recent edits have not reached the server yet. Resume live editing to send them, then stop it.",
      ),
    ),
  ).toBeNull();
  const error = liveStopRelayError({ code: "host-not-loaded", sessionHost: "starting" })!;
  expect(error.message.startsWith("Live editing did not stop.")).toBe(true);
  expect(readLiveStopRefusal(error)?.code).toBe("host-not-loaded");
  expect(readLiveStopRefusal(new Error(HOST_STOP_CASES[5][2]))).toBeNull();
});
