import { expect, it } from "vitest";
import { moveReceivedWidgets } from "./moveReceivedWidgets";

const refusal = (status: number) => Object.assign(new Error("server words"), { status });
const move = (error: unknown) =>
  moveReceivedWidgets(
    () => Promise.reject(error),
    "share",
    { canvasId: "canvas", moves: [] },
    new AbortController().signal,
  );

it("says why the server didn't move a widget", async () => {
  expect(await move(refusal(409))).toBe(false);
  await expect(move(refusal(403))).rejects.toThrow(/need Edit access/);
  await expect(move(refusal(404))).rejects.toThrow(/access may have ended/);
  await expect(move(refusal(429))).rejects.toThrow("server words");
});
