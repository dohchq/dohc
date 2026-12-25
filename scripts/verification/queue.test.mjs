import assert from "node:assert/strict";
import test from "node:test";
import { attemptOutcome } from "./queue.mjs";

test("only a receipt for this exact attempt counts", () => {
  const grant = { request: "r", attempt: 2, head: "h", base: "b" };
  const receipt = (fields) => ({ grant, commit: "h", baseCommit: "b", final: true, ...fields });
  assert.equal(attemptOutcome(receipt({ verdict: "PASS" }), grant).outcome, "passed");
  assert.equal(
    attemptOutcome(receipt({ verdict: "FAIL", failure: { kind: "check" }, error: "tests" }), grant)
      .outcome,
    "failed",
  );
  assert.equal(
    attemptOutcome(
      receipt({ verdict: "FAIL", failure: { kind: "environment", cause: "doctor" } }),
      grant,
    ).cause,
    "doctor",
  );
  assert.equal(attemptOutcome(receipt({ verdict: "RUNNING" }), grant).outcome, "environment");
  assert.equal(
    attemptOutcome(receipt({ verdict: "PASS", final: false }), grant).outcome,
    "environment",
    "a pass saved before teardown finished is not trusted",
  );
  assert.equal(
    attemptOutcome({ ...receipt({ verdict: "PASS" }), grant: { ...grant, attempt: 1 } }, grant)
      .outcome,
    "environment",
    "an earlier attempt's pass is not this attempt's",
  );
  assert.equal(attemptOutcome(null, grant).outcome, "environment");
  assert.equal(
    attemptOutcome(receipt({ verdict: "PASS" }), grant, { stopped: "time limit" }).outcome,
    "failed",
  );
  assert.equal(attemptOutcome(null, grant, { stopped: "cancelled" }).outcome, "cancelled");
  assert.equal(
    attemptOutcome(null, grant, { stopped: "time budget" }).outcome,
    "error",
    "a run cut short by the shared budget gets no verdict",
  );
});
