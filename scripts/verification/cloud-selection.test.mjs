import assert from "node:assert/strict";
import test from "node:test";
import { cloudChangedFiles } from "./cloud.mjs";

test("manual, merge-group, and main cloud selection keep the full inventory without reading a PR base", () => {
  for (const event of ["workflow_dispatch", "merge_group", "push"]) {
    assert.equal(
      cloudChangedFiles({ GITHUB_EVENT_NAME: event, PR_BASE_SHA: "unavailable" }, "not-a-checkout"),
      null,
      event,
    );
  }
});
