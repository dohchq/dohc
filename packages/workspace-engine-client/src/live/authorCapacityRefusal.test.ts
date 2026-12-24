import { expect, it } from "vitest";
import {
  DaemonRefusalError,
  isTransientEngineRefusal,
  isYdocAuthorCapacityRefusal,
  isYdocUpdateAdmissionRefusal,
} from "./daemonLiveAdapter";

it("retries only the author-capacity limit refusal", () => {
  const capacity = new DaemonRefusalError(
    { code: "LIMIT_EXCEEDED", message: "ydoc-author-capacity", retry: "no" },
    null,
  );
  const oversized = new DaemonRefusalError(
    { code: "LIMIT_EXCEEDED", message: "author details too large", retry: "no" },
    null,
  );
  expect(isYdocAuthorCapacityRefusal(capacity)).toBe(true);
  expect(isTransientEngineRefusal(capacity)).toBe(true);
  expect(isTransientEngineRefusal(oversized)).toBe(false);
});

it("does not infer non-admission from other codes with retry no", () => {
  for (const code of [
    "CANCELLED",
    "INTERNAL",
    "DEADLINE_EXCEEDED",
    "OVERLOADED",
    "RELAY_INVALID_RESPONSE",
  ] as const) {
    expect(
      isYdocUpdateAdmissionRefusal(
        new DaemonRefusalError({ code, message: "uncertain", retry: "no" }, null),
      ),
    ).toBe(false);
  }
});

it("does not retire an edit on a transient refusal", () => {
  for (const message of [
    "ydoc-lineage-stale",
    "lineage-write-stale",
    "lineage-epoch-changed",
    "lineage-predecessor-mismatch",
    "lineage-state-vector-mismatch",
  ]) {
    expect(
      isYdocUpdateAdmissionRefusal(
        new DaemonRefusalError({ code: "INVALID_PARAMS", message, retry: "no" }, null),
      ),
    ).toBe(false);
  }
});

it("retires an edit on a definitive refusal", () => {
  for (const message of [
    "update-too-large",
    "content-kind-mismatch",
    "malformed-update",
    "workspace operation failed",
  ]) {
    expect(
      isYdocUpdateAdmissionRefusal(
        new DaemonRefusalError({ code: "INVALID_PARAMS", message, retry: "no" }, null),
      ),
    ).toBe(true);
  }
});

it("keeps an oversized reply ambiguous after execution", () => {
  const wireError = {
    code: "INTERNAL",
    message: "response-wire-limit-exceeded",
    retry: "afterBackoff",
  } as const;
  const refusal = new DaemonRefusalError(wireError, null);
  expect(refusal.disposition).toBe("afterBackoff");
  expect(isYdocUpdateAdmissionRefusal(refusal)).toBe(false);
  expect(isYdocUpdateAdmissionRefusal({ wireError })).toBe(false);
});
