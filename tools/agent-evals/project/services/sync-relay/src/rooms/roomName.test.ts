import { expect, it } from "vitest";
import { roomName } from "./roomName";

it("joins the workspace and the path", () => {
  expect(roomName("ws-1", "notes/plan.md")).toBe("ws-1/notes/plan.md");
});
