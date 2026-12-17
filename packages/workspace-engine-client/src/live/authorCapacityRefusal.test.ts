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

it.each(["INVALID_PARAMS", "LIMIT_EXCEEDED"] as const)(
  "retires unknown %s input refusals",
  (code) => {
    expect(
      isYdocUpdateAdmissionRefusal(
        new DaemonRefusalError({ code, message: "future-refusal", retry: "no" }, null),
      ),
    ).toBe(true);
  },
);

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

it("retries only the pending settlement discriminator", () => {
  const pending = new DaemonRefusalError(
    { code: "OVERLOADED", message: "settlement-materialization-pending", retry: "afterBackoff" },
    null,
  );
  const other = new DaemonRefusalError(
    { code: "OVERLOADED", message: "another failure", retry: "no" },
    null,
  );
  expect(isTransientEngineRefusal(pending)).toBe(true);
  expect(isTransientEngineRefusal(other)).toBe(false);
});

it("retries a reader with retries left and not one the engine gave up on", () => {
  const retryable = new DaemonRefusalError(
    { code: "OVERLOADED", message: "markdown-reader-retryable", retry: "afterBackoff" },
    null,
  );
  const exhausted = new DaemonRefusalError(
    { code: "INTERNAL", message: "workspace operation failed", retry: "no" },
    null,
  );
  expect(isTransientEngineRefusal(retryable)).toBe(true);
  expect(isTransientEngineRefusal(exhausted)).toBe(false);
});
