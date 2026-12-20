import { expect, it } from "vitest";
import { isRoomOrAutomationRun } from "./socketAdmission";

it("counts a Room's run and an automation's run, and no other", () => {
  const room = { wireId: "room-wire", folder: "canvas-1" };
  expect(isRoomOrAutomationRun({ depth: 0, room })).toBe(true);
  expect(isRoomOrAutomationRun({ depth: 1 })).toBe(true);
  expect(isRoomOrAutomationRun({ depth: 2, room })).toBe(true);
  expect(isRoomOrAutomationRun({ depth: 0 })).toBe(false);
  expect(isRoomOrAutomationRun(undefined)).toBe(false);
});
