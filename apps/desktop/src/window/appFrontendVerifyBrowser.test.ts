import { expect, it, vi } from "vitest";
import { backendObservations } from "./appFrontendVerifyBrowser";

vi.mock("electron", () => ({}));
vi.mock("./appViews", () => ({}));

it("matches calls beyond the report limit and excludes calls started before the click", () => {
  const calls = backendObservations([{ status: 200 }, { operation: "load" }]);
  const call = { op: "backend.invoke", operation: "load", ok: true, status: 200 } as const;
  for (let n = 1; n <= 64; n++) calls.record(n, { ...call, operation: "sync" });
  expect(calls.missing()).toEqual([{ operation: "load" }]);
  calls.record(65, call);
  expect(calls.missing()).toEqual([]);
  calls.click(66, { operation: "save" });
  calls.record(66, { ...call, operation: "save" });
  expect(calls.missing()).toEqual([{ operation: "save" }]);
  calls.record(67, { ...call, operation: "save" });
  expect(calls.missing()).toEqual([]);
  expect(calls.report).toHaveLength(64);
  expect(calls.report.every(({ operation }) => operation === "sync")).toBe(true);
});
